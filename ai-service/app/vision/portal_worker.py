"""Portal direcional: acompanha pés das pessoas, exige cruzamento, confirmação e detecção facial real (YuNet + SFace)."""
import threading
import time
import os
import socket
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse, unquote

os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp|stimeout;8000000")

import cv2
import numpy as np
import requests
import torch
from ultralytics import YOLO
import supervision as sv
from app.vision.portal_counter import (DirectionalGate, DEFAULT_ENTRY, DEFAULT_CONFIRM,
                                       within_quad, signed_distance, midpoint, segment_position)
from app.vision.global_tracking import AppearanceEncoder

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
        parsed = urlparse(url)
        self.file_source = parsed.scheme == 'file'
        capture_url = unquote(parsed.path) if self.file_source else url
        if parsed.scheme == "rtsp" and parsed.hostname:
            # Teste rapido da porta: o OpenCV abre um fluxo por vez (trava global),
            # entao uma camera desligada nao pode segurar a abertura das outras.
            try:
                socket.create_connection((parsed.hostname, parsed.port or 554), timeout=2).close()
            except OSError:
                raise RuntimeError("Câmera fora da rede (porta RTSP sem resposta)")
        self.acceleration = "software"
        self.capture = None
        if os.name == "nt" and hasattr(cv2, "VIDEO_ACCELERATION_D3D11"):
            try:
                accelerated = cv2.VideoCapture(
                    capture_url,
                    cv2.CAP_FFMPEG,
                    [cv2.CAP_PROP_HW_ACCELERATION, cv2.VIDEO_ACCELERATION_D3D11],
                )
                if (accelerated.isOpened()
                        and accelerated.get(cv2.CAP_PROP_HW_ACCELERATION) == cv2.VIDEO_ACCELERATION_D3D11):
                    self.capture = accelerated
                    self.acceleration = "D3D11"
                else:
                    accelerated.release()
            except Exception:
                pass
        if self.capture is None:
            self.capture = cv2.VideoCapture(capture_url)
        if not self.capture.isOpened():
            raise RuntimeError("Não foi possível abrir o fluxo de vídeo")
        self.capture.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        self.condition = threading.Condition()
        self.frame = None
        self.frame_image = None
        self.frame_high_quality = None
        self.frame_high_index = -1
        self.frame_at = 0
        self.sequence = 0
        self.running = True
        self.failed = False
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def _read(self):
        failures = 0
        fps = self.capture.get(cv2.CAP_PROP_FPS) if self.file_source else 0
        frame_interval = 1 / fps if fps and 0 < fps <= 120 else 0
        next_frame_at = time.monotonic()
        while self.running:
            if frame_interval:
                delay = next_frame_at - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                next_frame_at += frame_interval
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
                self.frame_at = time.monotonic()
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
            return self.frame, self.sequence, self.failed, self.frame_at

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
                 confidence=0.25, roi=None, entry_y=0.78, confirm_y=0.71,
                 entry_line=None, confirmation_line=None, global_tracker=None,
                 counting=True, overlay=True):
        self.camera_id = camera_id
        # counting: conta entradas/saidas, gera eventos, fotos e IDs globais.
        # overlay: desenha caixas, IDs e placar no video.
        # Os dois desligados = so transmite o video, sem rodar a IA.
        self.counting = bool(counting)
        self.overlay = bool(overlay)
        self.source = source
        self.backend_url = backend_url
        configured_model = os.getenv("UEFLUX_PERSON_MODEL")
        self.model_name = configured_model or model
        if not configured_model and os.name == "nt":
            windows_ml_model = Path(__file__).resolve().parents[2] / "models" / "yolo11n-seg.onnx"
            if windows_ml_model.is_file():
                self.model_name = str(windows_ml_model)
        self.inference_provider = "aguardando inferência"
        self.decoder_acceleration = "aguardando vÃ­deo"
        self.max_frame_dim = max(640, int(os.getenv("UEFLUX_MAX_FRAME_DIM", "1920")))
        self.face_detection_interval = max(0.8, float(os.getenv("UEFLUX_FACE_DETECTION_INTERVAL", "2.0")))
        self.processing_resolution = "aguardando quadro"
        self.model_speed = {}
        self.raw_detections = 0
        self.filtered_detections = 0
        self.processing_ms = 0.0
        self.confidence = confidence
        self.inference_size = max(320, int(os.getenv("UEFLUX_INFERENCE_SIZE", "640")))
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
        self.global_tracker = global_tracker
        self.encoder = None
        self.appearance_provider = "aguardando associaÃ§Ã£o"
        self.global_ids = {}
        self.last_encoded = {}
        self.pending_passages = {}
        self.recent_tracks = {}
        self.track_positions = {}
        self.static_tracks = set()
        self.skipped_frames = 0
        self.frame_age_ms = 0
        self.snapshots_dir = Path(os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots"))
        try:
            self.snapshots_dir.mkdir(parents=True, exist_ok=True)
        except Exception:
            pass
        self.person_snapshots = {}
        self.last_snapshot_time = {}
        self.snapshot_quality = {}
        self.track_face_vectors = {}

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

    def apply_resolution(self, tracker_id, global_id):
        with self.geometry_lock:
            self.global_ids[int(tracker_id)] = global_id
            if int(tracker_id) in self.person_snapshots:
                self.person_snapshots[global_id] = self.person_snapshots[int(tracker_id)]
                if self.global_tracker is not None:
                    self.global_tracker.set_snapshot(global_id, self.person_snapshots[int(tracker_id)], has_face=True)
            pending = self.pending_passages.pop(int(tracker_id), [])
            accepted = []
            for event_type in pending:
                if self.global_tracker.passage(global_id, self.camera_id, event_type):
                    if event_type == 'ENTRY':
                        self.entries += 1
                    else:
                        self.exits += 1
                    accepted.append(event_type)
        for event_type in accepted:
            self._publish_event(tracker_id, event_type, global_id, snapshot_path=self.person_snapshots.get(global_id))
        return accepted

    def snapshot(self, quality=95):
        with self.lock:
            if quality > 95 and self.frame_image is not None:
                if self.frame_high_index != self.frame_index:
                    ok, encoded = cv2.imencode('.jpg', self.frame_image,
                                               [cv2.IMWRITE_JPEG_QUALITY, min(100, max(96, quality))])
                    if ok:
                        self.frame_high_quality = encoded.tobytes()
                        self.frame_high_index = self.frame_index
                if self.frame_high_quality is not None:
                    return self.frame_high_quality, self.frame_index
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
                "pending_passages": sum(len(events) for events in self.pending_passages.values()),
                "geometry": geometry, "processed_frames": frame_index,
                "fps": round(fps, 1), "skipped_frames": self.skipped_frames,
                "frame_age_ms": round(self.frame_age_ms),
                "model": os.path.basename(self.model_name.rstrip("/")),
                "inference_provider": self.inference_provider,
                "decoder_acceleration": self.decoder_acceleration,
                "processing_resolution": self.processing_resolution,
                "model_speed_ms": self.model_speed,
                "raw_detections": self.raw_detections,
                "filtered_detections": self.filtered_detections,
                "appearance_provider": self.appearance_provider,
                "processing_ms": self.processing_ms,
                "counting": self.counting, "overlay": self.overlay}

    def options(self):
        return {"counting": self.counting, "overlay": self.overlay}

    def update_options(self, counting=None, overlay=None):
        with self.geometry_lock:
            if counting is not None:
                self.counting = bool(counting)
                if not self.counting:
                    self.pending_passages.clear()
            if overlay is not None:
                self.overlay = bool(overlay)
        if not self.counting and self.global_tracker is not None:
            self.global_tracker.set_visible(self.camera_id, [])
        return self.options()

    def geometry(self):
        return {
            "entry_line": [list(p) for p in self.gate.entry],
            "confirmation_line": [list(p) for p in self.gate.confirmation],
        }

    def update_geometry(self, entry_line, confirmation_line):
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
                four_k = [item for item in video_formats if (item.get("height") or 0) >= 2160]
                selected = four_k[0] if four_k else max(video_formats, key=lambda item: item.get("height") or 0)
                return selected["url"]
        if parsed.scheme in ("rtsp", "rtmp", "http", "https", "file"):
            return src
        raise ValueError("Fonte inválida: use YouTube, RTSP, HTTP(S) ou arquivo file://")

    def _save_face_snapshot(self, raw_img, box, tracker_id, global_id=None, mask=None):
        """
        Salva a foto SOMENTE se o detector neural YuNet confirmar que há um rosto humano real
        (olhos, nariz e boca validados). Nunca salva objetos, guarda-chuvas ou costas.
        """
        try:
            if self.encoder is None:
                return None, None, False

            face, face_score, face_vec = self.encoder.detect_and_crop_face(raw_img, box, mask=mask)
            if face is None or face.size == 0 or face_score < 0.60:
                return None, None, False

            if face_vec is not None:
                self.track_face_vectors[tracker_id] = face_vec

            identifier = global_id or f"trk-{tracker_id}"
            gray = cv2.cvtColor(face, cv2.COLOR_BGR2GRAY)
            sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
            quality = (face_score ** 2) * (face.shape[0] * face.shape[1]) * (max(1.0, sharpness) ** 0.30)

            previous_quality = self.snapshot_quality.get(identifier, 0.0)
            previous_path = self.person_snapshots.get(global_id or tracker_id)
            if previous_path and quality <= previous_quality * 1.05:
                return previous_path, face_vec, True

            safe_id = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(identifier))
            ts = int(time.time() * 1000)
            filename = f"face_{safe_id}_{ts}.jpg"
            filepath = self.snapshots_dir / filename

            success = cv2.imwrite(str(filepath), face, [cv2.IMWRITE_JPEG_QUALITY, 95])
            if not success:
                self.error = f"Não foi possível gravar a foto em {filepath}"
                return None, face_vec, False

            rel_url = f"/snapshots/{filename}"
            self.snapshot_quality[identifier] = quality
            self.person_snapshots[tracker_id] = rel_url
            if global_id:
                self.person_snapshots[global_id] = rel_url
                self.snapshot_quality[global_id] = max(quality, self.snapshot_quality.get(global_id, 0.0))
                if self.global_tracker is not None:
                    self.global_tracker.set_snapshot(global_id, rel_url, has_face=True)
            return rel_url, face_vec, True
        except Exception:
            return None, None, False

    def _publish_event(self, tracker_id, event_type, global_id=None, snapshot_path=None):
        payload = {"cameraId": self.camera_id, "trackerId": int(tracker_id),
                   "eventType": event_type, "confidence": self.confidence,
                   "timestamp": datetime.now(timezone.utc).isoformat()}
        if global_id:
            payload['globalId'] = global_id
        snap = (snapshot_path or
                self.person_snapshots.get(tracker_id) or
                (self.person_snapshots.get(global_id) if global_id else None))
        if snap:
            payload['snapshotPath'] = snap
        try:
            response = requests.post(self.backend_url, json=payload, timeout=3)
            response.raise_for_status()
        except Exception as exc:
            self.error = "Evento não persistido: " + str(exc)

    def _loop(self):
        reader = None
        try:
            model = YOLO(self.model_name)
            try:
                self.encoder = AppearanceEncoder()
                self.appearance_provider = self.encoder.provider
            except Exception as exc:
                self.error = f'Associacao visual indisponivel: {exc}'
            tracker = sv.ByteTrack(
                track_activation_threshold=0.35,
                lost_track_buffer=180,
                minimum_matching_threshold=0.25,
                minimum_consecutive_frames=3,
            )
            last_sequence = 0
            model_tuned = False
            mask_annotator = sv.MaskAnnotator(color_lookup=sv.ColorLookup.TRACK, opacity=0.38)
            poly_annotator = sv.PolygonAnnotator(color_lookup=sv.ColorLookup.TRACK, thickness=2)
            box_annotator = sv.BoxAnnotator(color_lookup=sv.ColorLookup.TRACK, thickness=2)
            label_annotator = sv.LabelAnnotator(
                color_lookup=sv.ColorLookup.TRACK,
                text_scale=0.72,
                text_thickness=2,
                text_padding=8,
                border_radius=8,
                text_position=sv.Position.TOP_CENTER,
            )
            while self.is_running:
                if reader is None:
                    self.status = "connecting"
                    try:
                        url = self._resolve_source()
                        reader = LatestFrameCapture(url)
                        self.decoder_acceleration = reader.acceleration
                        last_sequence = 0
                        self.status = "processing"
                        self.error = None
                    except Exception as exc:
                        self.status = "reconnecting"
                        self.error = str(exc)
                        time.sleep(2.0)
                        continue

                img, sequence, failed, frame_at = reader.latest(last_sequence)
                if sequence == last_sequence:
                    if failed:
                        reader.close()
                        reader = None
                        time.sleep(1)
                    continue
                processing_started = time.perf_counter()
                self.skipped_frames += max(0, sequence - last_sequence - 1)
                last_sequence = sequence
                source_height, source_width = img.shape[:2]
                frame_scale = min(1.0, self.max_frame_dim / max(source_height, source_width))
                if frame_scale < 1.0:
                    img = cv2.resize(
                        img,
                        (round(source_width * frame_scale), round(source_height * frame_scale)),
                        interpolation=cv2.INTER_AREA,
                    )
                height, width = img.shape[:2]
                self.processing_resolution = f"{width}x{height}"
                if not self.counting and not self.overlay:
                    ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 90])
                    self.frame_age_ms = max(0, (time.monotonic() - frame_at) * 1000)
                    if ok:
                        self.processing_ms = round((time.perf_counter() - processing_started) * 1000, 1)
                        self.raw_detections = self.filtered_detections = 0
                        with self.lock:
                            self.frame = jpg.tobytes()
                            self.frame_image = img.copy()
                            self.frame_high_quality = None
                            self.frame_high_index = -1
                            self.frame_index += 1
                            self.frame_times.append(time.monotonic())
                            self.people_visible = 0
                    continue
                result = model(img, classes=[0], conf=max(0.32, self.confidence),
                               imgsz=self.inference_size, verbose=False)[0]
                self.model_speed = {
                    key: round(float(value), 1)
                    for key, value in (result.speed or {}).items()
                }
                self.raw_detections = len(result.boxes) if result.boxes is not None else 0
                if self.inference_provider == "aguardando inferência":
                    predictor_model = getattr(getattr(model, "predictor", None), "model", None)
                    backend = getattr(predictor_model, "backend", None)
                    session = getattr(backend, "session", None)
                    providers = session.get_providers() if session is not None else []
                    self.inference_provider = providers[0] if providers else "PyTorch"
                if not model_tuned:
                    limit_openvino_threads(model, self.model_name)
                    model_tuned = True
                detections = sv.Detections.from_ultralytics(result)
                if len(detections) > 1:
                    detections = detections.with_nms(threshold=0.45)
                if len(detections) > 0:
                    valid_idx = []
                    for i in range(len(detections)):
                        box = detections.xyxy[i]
                        w = box[2] - box[0]
                        h = box[3] - box[1]
                        c = float(detections.confidence[i]) if detections.confidence is not None else 1.0
                        aspect_ratio = h / max(1.0, w)

                        # Filtro rigoroso de silhueta humana: elimina guarda-chuvas, cadeiras, caixas e objetos baixos
                        if h < 65 * frame_scale or w < 26 * frame_scale:
                            continue
                        if aspect_ratio < 1.12:
                            continue
                        if c < 0.48 and aspect_ratio < 1.35:
                            continue
                        if c < 0.36:
                            continue
                        valid_idx.append(i)
                    if len(valid_idx) < len(detections):
                        detections = detections[valid_idx]
                self.filtered_detections = len(detections)
                tracked = tracker.update_with_detections(detections)
                raw_img = img.copy()

                if tracked.tracker_id is not None and len(tracked.tracker_id) > 0:
                    valid_mask = np.array([tid is not None for tid in tracked.tracker_id])
                    tracked = tracked[valid_mask]

                active_ids = set()
                events_to_publish = []
                labels = []
                feet_to_draw = []
                visible_non_static_tids = []

                with self.geometry_lock:
                    gate = self.gate
                    reverse_gate = self.reverse_gate
                    for box, mask, conf, _, tracker_id, _ in tracked:
                        if tracker_id is None:
                            continue
                        tracker_id = int(tracker_id)
                        x1, y1, x2, y2 = [int(v) for v in box]
                        if mask is not None and mask.any():
                            ys, xs = np.where(mask)
                            y_max = float(ys.max())
                            bottom_xs = xs[ys >= y_max - 4]
                            x_center = float(np.mean(bottom_xs)) if len(bottom_xs) > 0 else (x1 + x2) / 2
                            foot = (x_center / width, y_max / height)
                        else:
                            foot = ((x1 + x2) / (2 * width), y2 / height)

                        inside = within_quad(foot, gate.quad)
                        start_distance = signed_distance(gate.entry, foot, midpoint(gate.confirmation))
                        lateral = segment_position(gate.entry, foot)
                        approaching = (-.12 <= start_distance < 0 and -0.1 <= lateral <= 1.1)

                        # 0. Avalia movimento ANTES de criar ID global (impede que objetos estáticos virem pessoas)
                        dq = self.track_positions.setdefault(tracker_id, deque(maxlen=60))
                        dq.append((foot[0], foot[1]))
                        xs = [pt[0] for pt in dq]
                        ys = [pt[1] for pt in dq]
                        displacement = max(max(xs) - min(xs), max(ys) - min(ys)) if len(dq) > 1 else 0.0

                        if len(dq) >= 24 and displacement < 0.015 and not inside and not approaching:
                            self.static_tracks.add(tracker_id)
                        elif displacement > 0.030:
                            self.static_tracks.discard(tracker_id)

                        if tracker_id in self.static_tracks:
                            continue

                        visible_non_static_tids.append(tracker_id)
                        now_mono = time.monotonic()

                        # 1. Continuidade espacial (45s): se o ByteTrack recriar o tracker_id para a mesma pessoa na sala
                        if tracker_id not in self.global_ids:
                            best_match_gid = None
                            best_dist = 0.42
                            for prev_tid, prev_data in list(self.recent_tracks.items()):
                                if now_mono - prev_data['time'] > 45.0:
                                    self.recent_tracks.pop(prev_tid, None)
                                    continue
                                if prev_tid == tracker_id:
                                    continue
                                candidate_gid = prev_data.get('global_id')
                                if not candidate_gid or candidate_gid in {self.global_ids.get(t) for t in active_ids}:
                                    continue
                                pfoot = prev_data['foot']
                                dist = ((foot[0] - pfoot[0]) ** 2 + (foot[1] - pfoot[1]) ** 2) ** 0.5
                                if dist < best_dist:
                                    best_dist = dist
                                    best_match_gid = candidate_gid

                            if best_match_gid:
                                self.global_ids[tracker_id] = best_match_gid
                                if self.global_tracker is not None:
                                    with self.global_tracker.lock:
                                        self.global_tracker.local[(self.camera_id, tracker_id)] = best_match_gid

                        # 2. Tenta detectar rosto humano real (YuNet + SFace)
                        snap_url = None
                        face_vec = self.track_face_vectors.get(tracker_id)
                        has_face = tracker_id in self.person_snapshots or (
                            self.global_ids.get(tracker_id) in self.person_snapshots
                        )

                        should_try_face = (
                            not has_face
                            or (now_mono - self.last_snapshot_time.get(tracker_id, 0) > 4.0)
                        )
                        if self.counting and should_try_face and (
                                now_mono - self.last_snapshot_time.get(tracker_id, 0) > self.face_detection_interval):
                            self.last_snapshot_time[tracker_id] = now_mono
                            detected_url, detected_fvec, detected_ok = self._save_face_snapshot(
                                raw_img, box, tracker_id, global_id=self.global_ids.get(tracker_id), mask=mask
                            )
                            if detected_ok:
                                snap_url = detected_url
                                has_face = True
                            if detected_fvec is not None:
                                face_vec = detected_fvec

                        # Só permite criar um NOVO ID se tiver rosto humano real confirmado OU movimento real/portal
                        is_moving_human = (len(dq) >= 4 and displacement >= 0.025) or inside or approaching
                        allow_new_id = bool(has_face or is_moving_human)

                        if self.counting and self.encoder is not None and self.global_tracker is not None and (
                            tracker_id not in self.global_ids
                            or now_mono - self.last_encoded.get(tracker_id, 0) > 2.5
                        ):
                            vector = self.encoder.encode(raw_img, box, mask=mask)
                            if vector is not None or face_vec is not None:
                                current_snap = snap_url or self.person_snapshots.get(tracker_id)
                                identifier = self.global_tracker.observe(
                                    self.camera_id,
                                    tracker_id,
                                    vector,
                                    position=foot,
                                    snapshot=current_snap if has_face else None,
                                    face_vector=face_vec,
                                    has_face=has_face,
                                    allow_new=allow_new_id,
                                )
                                if identifier:
                                    self.global_ids[tracker_id] = identifier
                                    if current_snap and has_face:
                                        self.person_snapshots[identifier] = current_snap
                                        self.global_tracker.set_snapshot(identifier, current_snap, has_face=True)
                                self.last_encoded[tracker_id] = now_mono

                        global_id = self.global_ids.get(tracker_id)
                        if global_id and tracker_id in self.person_snapshots and global_id not in self.person_snapshots:
                            self.person_snapshots[global_id] = self.person_snapshots[tracker_id]
                            if self.global_tracker is not None:
                                self.global_tracker.set_snapshot(global_id, self.person_snapshots[tracker_id], has_face=True)

                        self.recent_tracks[tracker_id] = {
                            'global_id': global_id,
                            'box': box,
                            'foot': foot,
                            'time': now_mono
                        }

                        if self.counting and global_id and tracker_id in self.pending_passages:
                            for event_type in self.pending_passages.pop(tracker_id):
                                if self.global_tracker.passage(global_id, self.camera_id, event_type):
                                    if event_type == 'ENTRY':
                                        self.entries += 1
                                    else:
                                        self.exits += 1
                                    events_to_publish.append((tracker_id, event_type, global_id, self.person_snapshots.get(global_id)))

                        active_ids.add(tracker_id)
                        counted = gate.update(tracker_id, foot, self.frame_index)
                        reverse_counted = reverse_gate.update(tracker_id, foot, self.frame_index)

                        if counted and self.counting:
                            # Ao cruzar a linha, força a criação/associação de ID caso ainda não tenha
                            if not global_id and self.encoder is not None and self.global_tracker is not None:
                                vec = self.encoder.encode(raw_img, box, mask=mask)
                                global_id = self.global_tracker.observe(
                                    self.camera_id, tracker_id, vec, position=foot,
                                    face_vector=face_vec, has_face=has_face, allow_new=True
                                )
                                if global_id:
                                    self.global_ids[tracker_id] = global_id
                            snap_crossing, _, ok_face = self._save_face_snapshot(
                                raw_img, box, tracker_id, global_id=global_id, mask=mask
                            )
                            accepted = True
                            if self.global_tracker is not None:
                                if global_id:
                                    accepted = self.global_tracker.passage(global_id, self.camera_id, 'ENTRY')
                                    if snap_crossing and ok_face:
                                        self.global_tracker.set_snapshot(global_id, snap_crossing, has_face=True)
                                else:
                                    self.pending_passages.setdefault(tracker_id, []).append('ENTRY')
                                    accepted = False
                            if accepted:
                                self.entries += 1
                                events_to_publish.append((
                                    tracker_id, "ENTRY", global_id,
                                    (snap_crossing if ok_face else None) or self.person_snapshots.get(global_id) or self.person_snapshots.get(tracker_id)
                                ))

                        if reverse_counted and self.counting:
                            if not global_id and self.encoder is not None and self.global_tracker is not None:
                                vec = self.encoder.encode(raw_img, box, mask=mask)
                                global_id = self.global_tracker.observe(
                                    self.camera_id, tracker_id, vec, position=foot,
                                    face_vector=face_vec, has_face=has_face, allow_new=True
                                )
                                if global_id:
                                    self.global_ids[tracker_id] = global_id
                            snap_crossing, _, ok_face = self._save_face_snapshot(
                                raw_img, box, tracker_id, global_id=global_id, mask=mask
                            )
                            accepted = True
                            if self.global_tracker is not None:
                                if global_id:
                                    accepted = self.global_tracker.passage(global_id, self.camera_id, 'EXIT')
                                    if snap_crossing and ok_face:
                                        self.global_tracker.set_snapshot(global_id, snap_crossing, has_face=True)
                                else:
                                    self.pending_passages.setdefault(tracker_id, []).append('EXIT')
                                    accepted = False
                            if accepted:
                                self.exits += 1
                                events_to_publish.append((
                                    tracker_id, "EXIT", global_id,
                                    (snap_crossing if ok_face else None) or self.person_snapshots.get(global_id) or self.person_snapshots.get(tracker_id)
                                ))

                        state = gate.tracks.get(tracker_id)
                        is_counted = state.counted if state else False

                        global_id = self.global_ids.get(tracker_id)
                        if global_id:
                            parts = global_id.split("-")
                            if len(parts) >= 3 and parts[-1].isdigit():
                                tag = f"ID #{int(parts[-1]):02d}"
                            else:
                                tag = f"ID #{global_id}"
                        else:
                            tag = f"ID #{tracker_id:02d}" if isinstance(tracker_id, int) else f"ID #{tracker_id}"

                        if is_counted:
                            tag += " · OK"
                        elif inside:
                            tag += " · PORTAL"
                        labels.append(tag)

                        foot_color = (80, 211, 158) if is_counted else ((0, 190, 255) if (inside or approaching) else (180, 180, 180))
                        feet_to_draw.append(((int(foot[0] * width), int(foot[1] * height)), foot_color))

                    if self.global_tracker is not None:
                        self.global_tracker.set_visible(self.camera_id, visible_non_static_tids if self.counting else [])

                    gate.expire(self.frame_index)
                    reverse_gate.expire(self.frame_index)
                    counts = gate.counts(active_ids)
                    reverse_counts = reverse_gate.counts(active_ids)
                    self.armed = counts["armed"] + reverse_counts["armed"]
                    self.crossed = counts["crossed"] + reverse_counts["crossed"]

                for item in events_to_publish:
                    if len(item) == 4:
                        t_id, ev_type, g_id, s_path = item
                        self._publish_event(t_id, ev_type, g_id, snapshot_path=s_path)
                    else:
                        t_id, ev_type, g_id = item
                        self._publish_event(t_id, ev_type, g_id)

                # Filtra tracked para desenhar apenas trilhas ativas não-estáticas
                if self.overlay and len(tracked) > 0 and len(active_ids) > 0:
                    draw_mask = np.array([int(tid) in active_ids for tid in tracked.tracker_id])
                    tracked_to_draw = tracked[draw_mask]
                    if len(tracked_to_draw) > 0:
                        if tracked_to_draw.mask is not None and len(tracked_to_draw.mask) > 0:
                            img = mask_annotator.annotate(scene=img, detections=tracked_to_draw)
                            img = poly_annotator.annotate(scene=img, detections=tracked_to_draw)
                        else:
                            img = box_annotator.annotate(scene=img, detections=tracked_to_draw)
                        img = label_annotator.annotate(scene=img, detections=tracked_to_draw, labels=labels)

                        for pt, col in feet_to_draw:
                            cv2.circle(img, pt, 4, col, -1)
                            cv2.circle(img, pt, 5, (20, 20, 20), 1)

                if self.overlay:
                    cv2.rectangle(img, (8, 8), (420, 74), (8, 17, 27), -1)
                    if self.counting:
                        header = f"PASSAGENS: {self.entries + self.exits}  ENTRADAS: {self.entries}  SAIDAS: {self.exits}"
                    else:
                        header = "CONTAGEM DESLIGADA"
                    cv2.putText(img, header, (17, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (90, 220, 170), 2)
                    model_label = "SEGMENTACAO YOLO11" if "seg" in self.model_name.lower() else "DETECCAO YOLO11"
                    cv2.putText(img, f"{model_label}  |  DETECTADAS: {len(active_ids)}", (17, 58),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.45, (230, 233, 238), 1)
                ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 95])
                self.frame_age_ms = max(0, (time.monotonic() - frame_at) * 1000)
                if ok:
                    self.processing_ms = round((time.perf_counter() - processing_started) * 1000, 1)
                    with self.lock:
                        self.frame = jpg.tobytes()
                        self.frame_image = img.copy()
                        self.frame_high_quality = None
                        self.frame_high_index = -1
                        self.frame_index += 1
                        self.frame_times.append(time.monotonic())
                        self.people_visible = len(active_ids)
        except Exception as exc:
            self.status = "error"
            self.error = str(exc)
        finally:
            if reader is not None:
                reader.close()
            if self.global_tracker is not None:
                self.global_tracker.release_camera(self.camera_id)
            self.is_running = False
            if self.status != "error":
                self.status = "stopped"
