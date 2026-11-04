"""Portal direcional: acompanha pés das pessoas, exige cruzamento e confirmação."""
import threading
import time
from datetime import datetime, timezone
from urllib.parse import urlparse

import cv2
import numpy as np
import requests
from ultralytics import YOLO
import supervision as sv
from app.vision.portal_counter import (DirectionalGate, DEFAULT_ENTRY, DEFAULT_CONFIRM,
                                       within_quad, signed_distance, midpoint, segment_position)

DEFAULT_ROI = [[0.408, 0.78], [0.569, 0.78], [0.513, 0.47], [0.443, 0.47]]


def is_inside(point, polygon):
    return cv2.pointPolygonTest(np.asarray(polygon, dtype=np.float32), point, False) >= 0


class PortalWorker:
    def __init__(self, camera_id, source, backend_url, model="yolov8n.pt",
                 confidence=0.38, roi=None, entry_y=0.78, confirm_y=0.71,
                 entry_line=None, confirmation_line=None):
        self.camera_id = camera_id
        self.source = source
        self.backend_url = backend_url
        self.model_name = model
        self.confidence = confidence
        self.roi = roi or DEFAULT_ROI
        self.entry_y = entry_y
        self.confirm_y = confirm_y
        self.is_running = False
        self.status = "idle"
        self.error = None
        self.entries = 0
        self.people_visible = 0
        self.frame = None
        self.frame_index = 0
        self.lock = threading.Lock()
        self.geometry_lock = threading.RLock()
        self.gate = DirectionalGate(entry=entry_line or DEFAULT_ENTRY,
                                    confirmation=confirmation_line or DEFAULT_CONFIRM)
        self.armed = 0
        self.crossed = 0
        self.thread = None

    def start(self):
        if self.is_running:
            return
        self.is_running = True
        self.status = "connecting"
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def stop(self):
        self.is_running = False
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=3)

    def snapshot(self):
        with self.lock:
            return self.frame, self.frame_index

    def metrics(self):
        with self.geometry_lock:
            geometry = self.geometry()
            armed = self.armed
            crossed = self.crossed
        return {"camera_id": self.camera_id, "running": self.is_running,
                "status": self.status, "error": self.error,
                "entries": self.entries, "people_visible": self.people_visible,
                "armed": armed, "crossed": crossed,
                "geometry": geometry, "processed_frames": self.frame_index}

    def geometry(self):
        return {
            "entry_line": [list(p) for p in self.gate.entry],
            "confirmation_line": [list(p) for p in self.gate.confirmation],
        }

    def update_geometry(self, entry_line, confirmation_line):
        # Reconstructs the gate and clears per-track stages, preserving session totals.
        updated = DirectionalGate(entry=entry_line, confirmation=confirmation_line)
        with self.geometry_lock:
            self.gate = updated
            self.armed = 0
            self.crossed = 0
            return self.geometry()

    def _resolve_source(self):
        src = self.source
        parsed = urlparse(src)
        if parsed.scheme in ("http", "https") and parsed.hostname in (
            "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"):
            import yt_dlp
            options = {"quiet": True, "no_warnings": True, "noplaylist": True}
            with yt_dlp.YoutubeDL(options) as ydl:
                info = ydl.extract_info(src, download=False)
                formats = info.get("formats", []) if info else []
                video_formats = [
                    item for item in formats
                    if item.get("url") and item.get("vcodec") not in (None, "none")
                ]
                if not video_formats:
                    raise RuntimeError("Transmissão do YouTube indisponível")
                # Prefer a <=720p video-only HLS variant to keep CPU inference practical.
                candidates = [item for item in video_formats if item.get("height", 0) <= 720]
                selected = max(candidates or video_formats, key=lambda item: item.get("height") or 0)
                return selected["url"]
        if parsed.scheme in ("rtsp", "rtmp", "http", "https", "file"):
            return src
        raise ValueError("Fonte inválida: use YouTube, RTSP, HTTP(S) ou arquivo file://")

    def _publish_event(self, tracker_id):
        payload = {"cameraId": self.camera_id, "trackerId": int(tracker_id),
                   "eventType": "ENTRY", "confidence": self.confidence,
                   "timestamp": datetime.now(timezone.utc).isoformat()}
        try:
            response = requests.post(self.backend_url, json=payload, timeout=3)
            response.raise_for_status()
        except Exception as exc:
            self.error = "Evento não persistido: " + str(exc)

    def _loop(self):
        cap = None
        try:
            model = YOLO(self.model_name)
            tracker = sv.ByteTrack()
            failures = 0
            while self.is_running:
                if cap is None or not cap.isOpened():
                    self.status = "connecting"
                    url = self._resolve_source()
                    cap = cv2.VideoCapture(url)
                    if not cap.isOpened():
                        raise RuntimeError("Não foi possível abrir o fluxo de vídeo")
                    failures = 0
                    self.status = "processing"
                    self.error = None

                success, img = cap.read()
                if not success:
                    failures += 1
                    if failures > 20:
                        cap.release()
                        cap = None
                        time.sleep(2)
                    else:
                        time.sleep(0.08)
                    continue
                failures = 0
                height, width = img.shape[:2]
                detections = sv.Detections.from_ultralytics(
                    model(img, classes=[0], conf=self.confidence, verbose=False)[0])
                tracked = tracker.update_with_detections(detections)
                visible = 0
                active_ids = set()
                events_to_publish = []
                with self.geometry_lock:
                    gate = self.gate
                    for box, _, conf, _, tracker_id, _ in tracked:
                        if tracker_id is None:
                            continue
                        tracker_id = int(tracker_id)
                        x1, y1, x2, y2 = [int(v) for v in box]
                        foot = ((x1 + x2) / (2 * width), y2 / height)
                        active_ids.add(tracker_id)
                        inside = within_quad(foot, gate.quad)
                        start_distance = signed_distance(gate.entry, foot, midpoint(gate.confirmation))
                        lateral = segment_position(gate.entry, foot)
                        approaching = (-.1 <= start_distance < 0 and 0 <= lateral <= 1)
                        counted = gate.update(tracker_id, foot, self.frame_index)
                        if counted:
                            self.entries += 1
                            events_to_publish.append(tracker_id)
                        if inside:
                            visible += 1
                        if not (inside or approaching):
                            continue
                        state = gate.tracks[tracker_id]
                        color = (80, 211, 158) if state.counted else (0, 190, 255)
                        cv2.rectangle(img, (x1, y1), (x2, y2), color, 2)
                        cv2.circle(img, (int(foot[0]*width), int(foot[1]*height)), 4, color, -1)
                        cv2.putText(img, f"ID {tracker_id}", (x1, max(16, y1-8)),
                                    cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 2)

                    gate.expire(self.frame_index)
                    counts = gate.counts(active_ids)
                    self.armed = counts["armed"]
                    self.crossed = counts["crossed"]

                for tracker_id in events_to_publish:
                    self._publish_event(tracker_id)

                # Geometry lines and direction arrow are drawn in the React SVG overlay,
                # so the operator can drag them without restarting video capture.
                cv2.rectangle(img, (8, 8), (310, 74), (8, 17, 27), -1)
                cv2.putText(img, f"ENTRADAS: {self.entries}  NA ROI: {visible}", (17, 34),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.65, (90, 220, 170), 2)
                cv2.putText(img, "ENTRADA DIRECIONAL | RETORNO IGNORADO", (17, 58),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.45, (230, 233, 238), 1)
                ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 78])
                if ok:
                    with self.lock:
                        self.frame = jpg.tobytes()
                        self.frame_index += 1
                        self.people_visible = visible
        except Exception as exc:
            self.status = "error"
            self.error = str(exc)
        finally:
            if cap is not None:
                cap.release()
            self.is_running = False
            if self.status != "error":
                self.status = "stopped"
