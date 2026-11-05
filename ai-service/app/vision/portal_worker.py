"""Portal direcional: acompanha pés das pessoas, exige cruzamento e confirmação."""
import threading
import time
import os
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import cv2
import numpy as np
import requests
import torch
from ultralytics import YOLO
import supervision as sv
from app.vision.portal_counter import (DirectionalGate, DEFAULT_ENTRY, DEFAULT_CONFIRM,
                                       within_quad, signed_distance, midpoint, segment_position)

DEFAULT_ROI = [[0.408, 0.78], [0.569, 0.78], [0.513, 0.47], [0.443, 0.47]]
torch.set_num_threads(max(1, int(os.getenv("UEFLUX_TORCH_THREADS", "2"))))
cv2.setNumThreads(1)


def limit_openvino_threads(model, model_path):
    """Keep concurrent camera models from each claiming the entire CPU."""
    if not model_path.endswith("_openvino_model"):
        return
    try:
        backend = model.predictor.model.backend
        core = backend.compile_model.func.__self__
        core.set_property("CPU", {"INFERENCE_NUM_THREADS": int(os.getenv("UEFLUX_OV_THREADS", "2"))})
        xml = next(Path(model_path).glob("*.xml"))
        ir = core.read_model(model=str(xml), weights=str(xml.with_suffix(".bin")))
        backend.ov_compiled_model = backend.compile_model(ir)
    except Exception as exc:
        print(f"OpenVINO thread limit unavailable: {type(exc).__name__}")


class LatestFrameCapture:
    """Continuously decode RTSP and keep only the newest frame for inference."""

    def __init__(self, url):
        self.capture = cv2.VideoCapture(url)
        if not self.capture.isOpened():
            raise RuntimeError("Não foi possível abrir o fluxo de vídeo")
        self.capture.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        self.condition = threading.Condition()
        self.frame = None
        self.sequence = 0
        self.running = True
        self.failed = False
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def _read(self):
        failures = 0
        while self.running:
            success, frame = self.capture.read()
            if not success:
                failures += 1
                if failures > 20:
                    break
                time.sleep(.03)
                continue
            failures = 0
            with self.condition:
                self.frame = frame
                self.sequence += 1
                self.condition.notify_all()
        with self.condition:
            self.failed = True
            self.condition.notify_all()

    def latest(self, previous_sequence, timeout=2):
        with self.condition:
            self.condition.wait_for(
                lambda: self.sequence != previous_sequence or self.failed or not self.running,
                timeout=timeout,
            )
            return self.frame, self.sequence, self.failed

    def close(self):
        self.running = False
        with self.condition:
            self.condition.notify_all()
        self.thread.join(timeout=1)
        self.capture.release()


def is_inside(point, polygon):
    return cv2.pointPolygonTest(np.asarray(polygon, dtype=np.float32), point, False) >= 0


class PortalWorker:
    def __init__(self, camera_id, source, backend_url, model="yolo11n-seg.pt",
                 confidence=0.20, roi=None, entry_y=0.78, confirm_y=0.71,
                 entry_line=None, confirmation_line=None):
        self.camera_id = camera_id
        self.source = source
        self.backend_url = backend_url
        self.model_name = os.getenv("UEFLUX_PERSON_MODEL") or model
        self.confidence = confidence
        self.inference_size = max(320, int(os.getenv("UEFLUX_INFERENCE_SIZE", "384")))
        self.roi = roi or DEFAULT_ROI
        self.entry_y = entry_y
        self.confirm_y = confirm_y
        self.is_running = False
        self.status = "idle"
        self.error = None
        self.entries = 0
        self.exits = 0
        self.people_visible = 0
        self.frame = None
        self.frame_index = 0
        self.frame_times = deque(maxlen=30)
        self.lock = threading.Lock()
        self.geometry_lock = threading.RLock()
        self.gate = DirectionalGate(entry=entry_line or DEFAULT_ENTRY,
                                    confirmation=confirmation_line or DEFAULT_CONFIRM)
        self.reverse_gate = DirectionalGate(entry=confirmation_line or DEFAULT_CONFIRM,
                                            confirmation=entry_line or DEFAULT_ENTRY)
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
        with self.lock:
            frame_index = self.frame_index
            times = tuple(self.frame_times)
        fps = (len(times) - 1) / (times[-1] - times[0]) if self.is_running and len(times) > 1 and times[-1] > times[0] else 0
        return {"camera_id": self.camera_id, "running": self.is_running,
                "status": self.status, "error": self.error,
                "entries": self.entries, "exits": self.exits,
                "passages": self.entries + self.exits,
                "people_visible": self.people_visible,
                "armed": armed, "crossed": crossed,
                "geometry": geometry, "processed_frames": frame_index,
                "fps": round(fps, 1), "model": os.path.basename(self.model_name.rstrip("/"))}

    def geometry(self):
        return {
            "entry_line": [list(p) for p in self.gate.entry],
            "confirmation_line": [list(p) for p in self.gate.confirmation],
        }

    def update_geometry(self, entry_line, confirmation_line):
        # Reconstructs the gate and clears per-track stages, preserving session totals.
        updated = DirectionalGate(entry=entry_line, confirmation=confirmation_line)
        reverse = DirectionalGate(entry=confirmation_line, confirmation=entry_line)
        with self.geometry_lock:
            self.gate = updated
            self.reverse_gate = reverse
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

    def _publish_event(self, tracker_id, event_type):
        payload = {"cameraId": self.camera_id, "trackerId": int(tracker_id),
                   "eventType": event_type, "confidence": self.confidence,
                   "timestamp": datetime.now(timezone.utc).isoformat()}
        try:
            response = requests.post(self.backend_url, json=payload, timeout=3)
            response.raise_for_status()
        except Exception as exc:
            self.error = "Evento não persistido: " + str(exc)

    def _loop(self):
        reader = None
        try:
            model = YOLO(self.model_name)
            tracker = sv.ByteTrack(
                track_activation_threshold=self.confidence,
                lost_track_buffer=45,
                minimum_matching_threshold=0.55,
                minimum_consecutive_frames=1,
            )
            last_sequence = 0
            model_tuned = False
            mask_annotator = sv.MaskAnnotator(color_lookup=sv.ColorLookup.TRACK, opacity=0.38)
            poly_annotator = sv.PolygonAnnotator(color_lookup=sv.ColorLookup.TRACK, thickness=2)
            box_annotator = sv.BoxAnnotator(color_lookup=sv.ColorLookup.TRACK, thickness=2)
            label_annotator = sv.LabelAnnotator(
                color_lookup=sv.ColorLookup.TRACK,
                text_scale=0.45,
                text_padding=4,
                border_radius=4,
            )
            while self.is_running:
                if reader is None:
                    self.status = "connecting"
                    url = self._resolve_source()
                    reader = LatestFrameCapture(url)
                    last_sequence = 0
                    self.status = "processing"
                    self.error = None

                img, sequence, failed = reader.latest(last_sequence)
                if sequence == last_sequence:
                    if failed:
                        reader.close()
                        reader = None
                        time.sleep(1)
                    continue
                last_sequence = sequence
                height, width = img.shape[:2]
                result = model(img, classes=[0], conf=self.confidence,
                               imgsz=self.inference_size, verbose=False)[0]
                if not model_tuned:
                    limit_openvino_threads(model, self.model_name)
                    model_tuned = True
                detections = sv.Detections.from_ultralytics(result)
                tracked = tracker.update_with_detections(detections)

                # Filter out unassigned tracks
                if tracked.tracker_id is not None and len(tracked.tracker_id) > 0:
                    valid_mask = np.array([tid is not None for tid in tracked.tracker_id])
                    tracked = tracked[valid_mask]

                active_ids = set()
                events_to_publish = []
                labels = []
                feet_to_draw = []
                with self.geometry_lock:
                    gate = self.gate
                    reverse_gate = self.reverse_gate
                    for box, mask, conf, _, tracker_id, _ in tracked:
                        if tracker_id is None:
                            continue
                        tracker_id = int(tracker_id)
                        x1, y1, x2, y2 = [int(v) for v in box]

                        # Instance mask bottom center for precise stance/foot contact
                        if mask is not None and mask.any():
                            ys, xs = np.where(mask)
                            y_max = float(ys.max())
                            bottom_xs = xs[ys >= y_max - 4]
                            x_center = float(np.mean(bottom_xs)) if len(bottom_xs) > 0 else (x1 + x2) / 2
                            foot = (x_center / width, y_max / height)
                        else:
                            foot = ((x1 + x2) / (2 * width), y2 / height)

                        active_ids.add(tracker_id)
                        inside = within_quad(foot, gate.quad)
                        start_distance = signed_distance(gate.entry, foot, midpoint(gate.confirmation))
                        lateral = segment_position(gate.entry, foot)
                        approaching = (-.1 <= start_distance < 0 and 0 <= lateral <= 1)
                        counted = gate.update(tracker_id, foot, self.frame_index)
                        reverse_counted = reverse_gate.update(tracker_id, foot, self.frame_index)
                        if counted:
                            self.entries += 1
                            events_to_publish.append((tracker_id, "ENTRY"))
                        if reverse_counted:
                            self.exits += 1
                            events_to_publish.append((tracker_id, "EXIT"))

                        state = gate.tracks.get(tracker_id)
                        is_counted = state.counted if state else False

                        tag = f"Pessoa #{tracker_id}"
                        if is_counted:
                            tag += " [OK]"
                        elif inside:
                            tag += " [PORTAL]"
                        labels.append(tag)

                        foot_color = (80, 211, 158) if is_counted else ((0, 190, 255) if (inside or approaching) else (180, 180, 180))
                        feet_to_draw.append(((int(foot[0] * width), int(foot[1] * height)), foot_color))

                    gate.expire(self.frame_index)
                    reverse_gate.expire(self.frame_index)
                    counts = gate.counts(active_ids)
                    reverse_counts = reverse_gate.counts(active_ids)
                    self.armed = counts["armed"] + reverse_counts["armed"]
                    self.crossed = counts["crossed"] + reverse_counts["crossed"]

                for tracker_id, event_type in events_to_publish:
                    self._publish_event(tracker_id, event_type)

                # Draw instance segmentation masks, outlines, and label tags
                if len(tracked) > 0:
                    if tracked.mask is not None and len(tracked.mask) > 0:
                        img = mask_annotator.annotate(scene=img, detections=tracked)
                        img = poly_annotator.annotate(scene=img, detections=tracked)
                    else:
                        img = box_annotator.annotate(scene=img, detections=tracked)
                    img = label_annotator.annotate(scene=img, detections=tracked, labels=labels)

                    for pt, col in feet_to_draw:
                        cv2.circle(img, pt, 4, col, -1)
                        cv2.circle(img, pt, 5, (20, 20, 20), 1)

                # Geometry lines and direction arrow are drawn in the React SVG overlay,
                # so the operator can drag them without restarting video capture.
                cv2.rectangle(img, (8, 8), (420, 74), (8, 17, 27), -1)
                cv2.putText(img, f"PASSAGENS: {self.entries + self.exits}  ENTRADAS: {self.entries}  SAIDAS: {self.exits}", (17, 34),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.52, (90, 220, 170), 2)
                cv2.putText(img, f"SEGMENTACAO YOLO11  |  DETECTADAS: {len(active_ids)}", (17, 58),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.45, (230, 233, 238), 1)
                ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 78])
                if ok:
                    with self.lock:
                        self.frame = jpg.tobytes()
                        self.frame_index += 1
                        self.frame_times.append(time.monotonic())
                        self.people_visible = len(active_ids)
        except Exception as exc:
            self.status = "error"
            self.error = str(exc)
        finally:
            if reader is not None:
                reader.close()
            self.is_running = False
            if self.status != "error":
                self.status = "stopped"
