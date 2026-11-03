"""Portal direcional: acompanha pés das pessoas, exige cruzamento e confirmação."""
import collections
import threading
import time
from datetime import datetime, timezone
from urllib.parse import urlparse

import cv2
import numpy as np
import requests
from ultralytics import YOLO
import supervision as sv

DEFAULT_ROI = [[0.405, 0.92], [0.576, 0.92], [0.576, 0.51], [0.405, 0.51]]


def is_inside(point, polygon):
    return cv2.pointPolygonTest(np.asarray(polygon, dtype=np.float32), point, False) >= 0


class PortalWorker:
    def __init__(self, camera_id, source, backend_url, model="yolov8n.pt",
                 confidence=0.38, roi=None, entry_y=0.78, confirm_y=0.58):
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
        self.tracks = {}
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
        return {"camera_id": self.camera_id, "running": self.is_running,
                "status": self.status, "error": self.error,
                "entries": self.entries, "people_visible": self.people_visible,
                "processed_frames": self.frame_index}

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
                polygon = [(int(x * width), int(y * height)) for x, y in self.roi]
                entry_line = self.entry_y * height
                confirm_line = self.confirm_y * height
                detections = sv.Detections.from_ultralytics(
                    model(img, classes=[0], conf=self.confidence, verbose=False)[0])
                tracked = tracker.update_with_detections(detections)
                visible = 0
                active_ids = set()
                for box, _, conf, _, tracker_id, _ in tracked:
                    if tracker_id is None:
                        continue
                    tracker_id = int(tracker_id)
                    x1, y1, x2, y2 = [int(v) for v in box]
                    foot = ((x1 + x2) // 2, y2)
                    inside = is_inside(foot, polygon)
                    active_ids.add(tracker_id)
                    state = self.tracks.setdefault(tracker_id, {"stage": 0, "last": foot, "seen": 0, "counted": False})
                    previous = state["last"]
                    state["seen"] = self.frame_index
                    # The subject must first be observed below entry threshold, then move up.
                    if state["stage"] == 0 and foot[1] >= entry_line and inside:
                        state["stage"] = 1
                    elif state["stage"] == 1 and inside and previous[1] >= entry_line and foot[1] < entry_line:
                        state["stage"] = 2
                    elif state["stage"] == 2 and inside and foot[1] <= confirm_line:
                        state["stage"] = 3
                        if not state["counted"]:
                            state["counted"] = True
                            self.entries += 1
                            self._publish_event(tracker_id)
                    if state["stage"] == 2 and foot[1] > entry_line + 12:
                        state["stage"] = 1  # return before confirmation => no count
                    state["last"] = foot
                    if inside:
                        visible += 1
                    color = (80, 211, 158) if state["counted"] else (0, 190, 255)
                    cv2.rectangle(img, (x1, y1), (x2, y2), color, 2)
                    cv2.circle(img, foot, 4, color, -1)
                    cv2.putText(img, f"ID {tracker_id}", (x1, max(16, y1-8)),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 2)

                for tid in list(self.tracks):
                    if self.frame_index - self.tracks[tid]["seen"] > 180:
                        del self.tracks[tid]
                cv2.polylines(img, [np.asarray(polygon, np.int32)], True, (255, 190, 50), 2)
                # Show entry / confirmation segments using ROI's horizontal extent
                left = min(p[0] for p in polygon)
                right = max(p[0] for p in polygon)
                cv2.line(img, (left, int(entry_line)), (right, int(entry_line)), (60, 225, 90), 3)
                cv2.line(img, (left, int(confirm_line)), (right, int(confirm_line)), (50, 210, 255), 2)
                arrow_x = (left + right)//2
                cv2.arrowedLine(img, (arrow_x, int(entry_line)-8),
                                (arrow_x, int(confirm_line)+8), (45, 80, 240), 3, tipLength=0.25)
                cv2.rectangle(img, (8, 8), (310, 74), (8, 17, 27), -1)
                cv2.putText(img, f"ENTRADAS: {self.entries}  NA ROI: {visible}", (17, 34),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.65, (90, 220, 170), 2)
                cv2.putText(img, "SENTIDO VALIDO: BAIXO -> CIMA", (17, 58),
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
