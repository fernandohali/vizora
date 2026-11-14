"""Portal direcional: acompanha os pés das pessoas e gera passagens pela linha de contagem.

Detecção e rastreamento rodam sempre que a análise está ligada; a linha de
contagem pode ser desativada sem parar o rastreamento. As passagens vão para
uma fila persistente (Outbox) com passageUid, nunca direto para a rede.
"""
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
from app.vision.face_worker import FaceTask
from app.vision.batch_inference import batch_inference_enabled, get_shared_engine
from app.vision.presence import PresenceMonitor, presence_enabled_for
from app.vision.passage_rules import LineConfig, PassageEvaluator
from app.vision.heatmap import HEATMAP

DEFAULT_ROI = [[0.408, 0.78], [0.569, 0.78], [0.513, 0.47], [0.443, 0.47]]
torch.set_num_threads(max(1, int(os.getenv("UEFLUX_TORCH_THREADS", "2"))))
cv2.setNumThreads(1)


def resolve_inference_device():
    """UEFLUX_DEVICE=auto|cpu|cuda|cuda:N. auto usa a GPU NVIDIA se o PyTorch a enxergar."""
    wanted = os.getenv("UEFLUX_DEVICE", "auto").strip().lower()
    if wanted == "cpu" or not torch.cuda.is_available():
        return "cpu"
    if wanted in ("auto", "cuda", ""):
        return "cuda:0"
    return wanted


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
                 counting=True, overlay=True, analysis=True, line_config=None, outbox=None,
                 face_processor=None):
        self.camera_id = camera_id
        self.face_processor = face_processor
        # analysis: roda detecção + rastreamento (desligado = só transmite o vídeo).
        # counting: linha de contagem ativa (desligada = rastreia, mas não gera passagens).
        # overlay: desenha caixas, IDs e placar no vídeo.
        self.analysis = bool(analysis)
        self.overlay = bool(overlay)
        if line_config is None:
            line_config = LineConfig(entry_line=entry_line or DEFAULT_ENTRY,
                                     confirmation_line=confirmation_line or DEFAULT_CONFIRM,
                                     enabled=bool(counting))
        self.line = line_config
        self.evaluator = PassageEvaluator(self.line)
        self.outbox = outbox
        self.passages_unlinked = 0
        self._reported_status = None
        self.source = source
        self.backend_url = backend_url
        configured_model = os.getenv("UEFLUX_PERSON_MODEL")
        self.model_name = configured_model or model
        self.device = resolve_inference_device()
        if self.device != "cpu" and self.model_name.rstrip("/").endswith("_openvino_model"):
            # OpenVINO roda só na CPU; com GPU NVIDIA usa os pesos PyTorch do mesmo modelo.
            self.model_name = os.getenv("UEFLUX_GPU_MODEL", "/app/models/yolo11n-seg.pt")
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
        self.frame_image = None  # último quadro anotado (numpy); usado pelos quadros sob demanda
        self.frame_index = 0
        self.frame_times = deque(maxlen=30)
        self.lock = threading.Lock()
        self.geometry_lock = threading.RLock()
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
        self.batch_engine = None  # motor de lote compartilhado (UEFLUX_BATCH_INFERENCE=1)
        self.presence = None  # contagem de presentes (UEFLUX_PRESENCE_CAMERAS)
        self.presence_error = None
        self.snapshots_dir =Path(os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots"))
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

    @property
    def counting(self):
        return self.line.enabled

    def apply_resolution(self, tracker_id, global_id):
        # As passagens já foram gravadas na hora do cruzamento (sem ID global).
        # A revisão manual só associa o track ao ID; não gera passagem nova.
        with self.geometry_lock:
            self.global_ids[int(tracker_id)] = global_id
            if int(tracker_id) in self.person_snapshots:
                self.person_snapshots[global_id] = self.person_snapshots[int(tracker_id)]
                if self.global_tracker is not None:
                    self.global_tracker.set_snapshot(global_id, self.person_snapshots[int(tracker_id)], has_face=True)
            linked = self.pending_passages.pop(int(tracker_id), [])
        return linked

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
                "passages_without_global_id": self.passages_unlinked,
                "reversals_suppressed": self.evaluator.suppressed,
                "line": self.line.to_dict(), "analysis": self.analysis,
                "geometry": geometry, "processed_frames": frame_index,
                "fps": round(fps, 1), "skipped_frames": self.skipped_frames,
                "frame_age_ms": round(self.frame_age_ms),
                "model": os.path.basename(self.model_name.rstrip("/")),
                "device": self.device,
                "inference_provider": self.inference_provider,
                "decoder_acceleration": self.decoder_acceleration,
                "processing_resolution": self.processing_resolution,
                "model_speed_ms": self.model_speed,
                "batch_inference": self.batch_engine.stats() if self.batch_engine is not None else None,
                "people_present": self.presence.count if self.presence is not None else None,
                "presence": self.presence.stats() if self.presence is not None else None,
                "presence_error": self.presence_error or (self.presence.last_error if self.presence is not None else None),
                "raw_detections": self.raw_detections,
                "filtered_detections": self.filtered_detections,
                "appearance_provider": self.appearance_provider,
                "processing_ms": self.processing_ms,
                "counting": self.counting, "overlay": self.overlay}

    def options(self):
        return {"counting": self.counting, "overlay": self.overlay, "analysis": self.analysis}

    def update_options(self, counting=None, overlay=None, analysis=None):
        if counting is not None and bool(counting) != self.line.enabled:
            self.apply_line_config({**self.line.to_dict(), "enabled": bool(counting)})
        with self.geometry_lock:
            if overlay is not None:
                self.overlay = bool(overlay)
            if analysis is not None:
                self.analysis = bool(analysis)
        if not self.analysis and self.global_tracker is not None:
            self.global_tracker.set_visible(self.camera_id, [])
        return self.options()

    def geometry(self):
        return {
            "entry_line": [list(p) for p in self.line.entry_line],
            "confirmation_line": [list(p) for p in self.line.confirmation_line],
        }

    def apply_line_config(self, data):
        """Aplica a configuração da linha (vinda do backend) sem reiniciar a câmera."""
        config = LineConfig.from_dict(data, fallback=self.line)
        with self.geometry_lock:
            self.line = config
            self.evaluator.apply(config)
            self.armed = 0
            self.crossed = 0
        return config.to_dict()

    def update_geometry(self, entry_line, confirmation_line):
        self.apply_line_config({**self.line.to_dict(), "entry_line": entry_line,
                                "confirmation_line": confirmation_line})
        return self.geometry()

    def _report_status(self):
        """Envia ao backend só as mudanças de estado (perda/retomada de sinal)."""
        current = (self.status, self.error if self.status != "processing" else None)
        if current == self._reported_status or self.outbox is None:
            return
        self._reported_status = current
        try:
            self.outbox.enqueue_camera_status(self.camera_id, current[0], current[1])
        except Exception:
            pass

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

    def _offer_face_crop(self, raw_img, box, all_boxes, tracker_id, track_key, prefer_save=True):
        """Envia apenas o recorte superior para o worker facial assíncrono (não bloqueia GPU/YOLO)."""
        if self.face_processor is None or raw_img is None or raw_img.size == 0:
            return
        h_img, w_img = raw_img.shape[:2]
        x1, y1, x2, y2 = [float(v) for v in box]
        bw = x2 - x1
        bh = y2 - y1
        if bw < 28 or bh < 45:
            return
        pad_x = max(12, int(bw * 0.18))
        pad_top = max(12, int(bh * 0.12))
        rx1 = max(0, int(x1 - pad_x))
        ry1 = max(0, int(y1 - pad_top))
        rx2 = min(w_img, int(x2 + pad_x))
        ry2 = min(h_img, int(y1 + max(48, bh * 0.62)))
        if rx2 - rx1 < 24 or ry2 - ry1 < 24:
            return
        crop = raw_img[ry1:ry2, rx1:rx2].copy()
        other_local = []
        for ob in all_boxes:
            if ob is box:
                continue
            ox1, oy1, ox2, oy2 = [float(v) for v in ob]
            if ox2 <= rx1 or ox1 >= rx2 or oy2 <= ry1 or oy1 >= ry2:
                continue
            if abs(ox1 - x1) < 2 and abs(oy1 - y1) < 2 and abs(ox2 - x2) < 2:
                continue
            other_local.append((ox1 - rx1, oy1 - ry1, ox2 - rx1, oy2 - ry1))
        gid = self.global_ids.get(tracker_id)
        person = self.global_tracker.people.get(gid) if (gid and self.global_tracker) else None
        self.face_processor.offer(
            FaceTask(
                track_key=track_key,
                camera_id=self.camera_id,
                tracker_id=int(tracker_id),
                person_crop_bgr=crop,
                crop_origin=(rx1, ry1),
                other_person_boxes_local=other_local,
                captured_at=time.time(),
                entered=bool(person.get('entered')) if person else False,
                passages_count=int(person.get('visits', 0)) if person else 0,
                prefer_save_snapshot=prefer_save,
            )
        )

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

    def _publish_event(self, tracker_id, event_type, global_id=None, snapshot_path=None,
                       timestamp=None, line_id=None, confidence=None):
        snap = (snapshot_path or
                self.person_snapshots.get(tracker_id) or
                (self.person_snapshots.get(global_id) if global_id else None))
        if self.outbox is not None:
            # Grava em disco antes de enviar; a entrega e os reenvios ficam com a fila.
            return self.outbox.enqueue_passage(
                camera_id=self.camera_id, event_type=event_type, tracker_id=tracker_id,
                global_id=global_id, counting_line_id=line_id, confidence=confidence,
                snapshot_path=snap, timestamp=timestamp,
            )
        payload = {"cameraId": self.camera_id, "trackerId": int(tracker_id),
                   "eventType": event_type,
                   "timestamp": timestamp or datetime.now(timezone.utc).isoformat()}
        if confidence is not None:
            payload["confidence"] = confidence
        if global_id:
            payload['globalId'] = global_id
        if line_id:
            payload['countingLineId'] = line_id
        if snap:
            payload['snapshotPath'] = snap
        try:
            response = requests.post(self.backend_url, json=payload, timeout=3)
            response.raise_for_status()
        except Exception as exc:
            self.error = "Evento não persistido: " + str(exc)
        return None

    def _loop(self):
        reader = None
        try:
            model = None
            if batch_inference_enabled(self.device):
                # Um único modelo na GPU para todas as câmeras, em microbatches.
                self.batch_engine = get_shared_engine(self.model_name, self.device, self.inference_size,
                                                      half=self.device != "cpu")
            else:
                self.batch_engine = None
                model = YOLO(self.model_name)
            if presence_enabled_for(self.camera_id):
                # Falha aqui não derruba a câmera: a contagem de passagens segue normal.
                try:
                    self.presence = PresenceMonitor.from_env(self.device).start()
                    self.presence_error = None
                except Exception as exc:
                    self.presence = None
                    self.presence_error = f"Contagem de presentes indisponível: {exc}"
            try:
                self.encoder = AppearanceEncoder()
                self.appearance_provider = self.encoder.provider
            except Exception as exc:
                self.error = f'Associacao visual indisponivel: {exc}'
            tracker = sv.ByteTrack(
                track_activation_threshold=0.35,
                lost_track_buffer=180,
                # Custo = 1 - IoU. 0.25 exigia 75% de sobreposicao entre quadros: a 10-20 fps
                # uma pessoa andando ganhava um ID novo a cada quadro e nunca atravessava
                # as duas linhas com o mesmo ID (quase nenhuma passagem era contada).
                # 0.8 e o padrao do ByteTrack (aceita a partir de 20% de sobreposicao).
                minimum_matching_threshold=0.8,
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
                self._report_status()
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
                if not self.analysis:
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
                if self.presence is not None:
                    self.presence.offer(img)  # varre em segundo plano, uma vez por intervalo
                confidence = max(0.32, self.confidence)
                if self.batch_engine is not None:
                    result = self.batch_engine.infer(img, confidence)
                else:
                    result = model(img, classes=[0], conf=confidence,
                                   imgsz=self.inference_size, device=self.device,
                                   half=self.device != "cpu", verbose=False)[0]
                self.model_speed = {
                    key: round(float(value), 1)
                    for key, value in (result.speed or {}).items()
                }
                self.raw_detections = len(result.boxes) if result.boxes is not None else 0
                if self.inference_provider == "aguardando inferência" and self.batch_engine is not None:
                    self.inference_provider = (f"CUDA {torch.cuda.get_device_name(self.device)} "
                                               f"(FP16, lote até {self.batch_engine.max_batch})")
                elif self.inference_provider == "aguardando inferência":
                    predictor_model = getattr(getattr(model, "predictor", None), "model", None)
                    backend = getattr(predictor_model, "backend", None)
                    session = getattr(backend, "session", None)
                    providers = session.get_providers() if session is not None else []
                    if self.device != "cpu":
                        self.inference_provider = f"CUDA {torch.cuda.get_device_name(self.device)} (FP16)"
                    else:
                        self.inference_provider = providers[0] if providers else (
                            "OpenVINO CPU" if self.model_name.rstrip("/").endswith("_openvino_model") else "PyTorch CPU")
                if not model_tuned and model is not None:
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
                    evaluator = self.evaluator
                    line = self.line
                    gate = evaluator.forward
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
                        HEATMAP.add(self.camera_id, foot, processing_started)  # zonas de calor
                        now_mono = time.monotonic()

                        # 1. Continuidade espacial (45s): se o ByteTrack recriar o tracker_id para a mesma pessoa na sala
                        if tracker_id not in self.global_ids:
                            best_match_gid = None
                            best_dist = 0.22
                            for prev_tid, prev_data in list(self.recent_tracks.items()):
                                age = now_mono - prev_data['time']
                                if age > 12.0:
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
                                if self.face_processor is not None:
                                    self.face_processor.merge_or_alias_track(
                                        f"cam:{self.camera_id}:trk:{tracker_id}",
                                        best_match_gid,
                                    )

                        # 2. Tenta detectar/validar rosto de forma assíncrona e não-bloqueante
                        snap_url = None
                        face_vec = self.track_face_vectors.get(tracker_id)
                        has_face = tracker_id in self.person_snapshots or (
                            self.global_ids.get(tracker_id) in self.person_snapshots
                        )
                        track_key = self.global_ids.get(tracker_id) or f"cam:{self.camera_id}:trk:{tracker_id}"
                        face_outcome = None

                        if self.analysis and self.face_processor is not None:
                            self._offer_face_crop(raw_img, box, tracked.xyxy, tracker_id, track_key, prefer_save=True)
                            face_outcome = self.face_processor.get_outcome(track_key)
                            centroid_vec = self.face_processor.get_centroid(track_key)
                            if centroid_vec is not None:
                                face_vec = centroid_vec
                                self.track_face_vectors[tracker_id] = centroid_vec
                            if face_outcome and face_outcome.best_image_path:
                                snap_url = face_outcome.best_image_path
                                has_face = face_outcome.state in (
                                    "FACE_VALIDATED",
                                    "PROBABLE_MATCH",
                                    "CONFIRMED_IDENTITY",
                                    "PHOTO_CAPTURED",
                                    "UNIDENTIFIED",
                                )
                                self.person_snapshots[tracker_id] = snap_url
                                if self.global_ids.get(tracker_id):
                                    self.person_snapshots[self.global_ids[tracker_id]] = snap_url
                        else:
                            should_try_face = (
                                not has_face
                                or (now_mono - self.last_snapshot_time.get(tracker_id, 0) > 4.0)
                            )
                            if self.analysis and should_try_face and (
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

                        if self.encoder is not None and self.global_tracker is not None and (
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
                                    quality_score=face_outcome.best_quality_score if face_outcome else None,
                                    biometric_state=face_outcome.state if face_outcome else None,
                                    face_frames_count=face_outcome.frames_evaluated if face_outcome else None,
                                )
                                if identifier:
                                    self.global_ids[tracker_id] = identifier
                                    if self.face_processor is not None and track_key != identifier:
                                        self.face_processor.merge_or_alias_track(track_key, identifier)
                                        track_key = identifier
                                    if current_snap and has_face:
                                        self.person_snapshots[identifier] = current_snap
                                        self.global_tracker.set_snapshot(
                                            identifier,
                                            current_snap,
                                            has_face=True,
                                            quality_score=face_outcome.best_quality_score if face_outcome else None,
                                            biometric_state=face_outcome.state if face_outcome else None,
                                        )
                                self.last_encoded[tracker_id] = now_mono

                        global_id = self.global_ids.get(tracker_id)
                        if global_id and self.global_tracker is not None and face_outcome is not None:
                            self.global_tracker.set_biometric_status(
                                global_id,
                                biometric_state=face_outcome.state,
                                quality_score=face_outcome.best_quality_score,
                                match_score=face_outcome.match_score,
                                match_threshold=face_outcome.confirm_threshold,
                                frames_evaluated=face_outcome.frames_evaluated,
                                authorized_person_id=face_outcome.candidate.person_id if face_outcome.candidate else None,
                                authorized_name=face_outcome.candidate.full_name if face_outcome.candidate else None,
                            )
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

                        active_ids.add(tracker_id)
                        # Passagens pela linha de contagem (vazio se a linha estiver desativada).
                        for event_type in evaluator.update(tracker_id, foot, self.frame_index):
                            crossed_at = datetime.now(timezone.utc).isoformat()
                            # Ao cruzar, tenta associar um ID global caso ainda não tenha.
                            if not global_id and self.encoder is not None and self.global_tracker is not None:
                                vec = self.encoder.encode(raw_img, box, mask=mask)
                                global_id = self.global_tracker.observe(
                                    self.camera_id, tracker_id, vec, position=foot,
                                    face_vector=face_vec, has_face=has_face, allow_new=True,
                                    quality_score=face_outcome.best_quality_score if face_outcome else None,
                                    biometric_state=face_outcome.state if face_outcome else None,
                                    face_frames_count=face_outcome.frames_evaluated if face_outcome else None,
                                )
                                if global_id:
                                    self.global_ids[tracker_id] = global_id
                                    if self.face_processor is not None and track_key != global_id:
                                        self.face_processor.merge_or_alias_track(track_key, global_id)
                                        track_key = global_id
                            if self.face_processor is not None:
                                self._offer_face_crop(raw_img, box, tracked.xyxy, tracker_id, global_id or track_key, prefer_save=True)
                                snap_crossing = self.person_snapshots.get(global_id) or self.person_snapshots.get(tracker_id)
                                ok_face = bool(snap_crossing)
                            else:
                                snap_crossing, _, ok_face = self._save_face_snapshot(
                                    raw_img, box, tracker_id, global_id=global_id, mask=mask
                                )
                            accepted = True
                            if self.global_tracker is not None and global_id:
                                # Mesmo ID global já registrou este sentido (ex.: duas câmeras
                                # no mesmo portal): não é uma passagem nova.
                                accepted = self.global_tracker.passage(global_id, self.camera_id, event_type)
                                if snap_crossing and ok_face:
                                    self.global_tracker.set_snapshot(global_id, snap_crossing, has_face=True)
                            if not accepted:
                                continue
                            if not global_id:
                                # Sem associação confiável: a passagem é gravada mesmo assim,
                                # sem ID global (nunca fica esperando e nunca se perde).
                                self.passages_unlinked += 1
                                self.pending_passages.setdefault(tracker_id, []).append(event_type)
                            if event_type == 'ENTRY':
                                self.entries += 1
                            else:
                                self.exits += 1
                            detection_confidence = float(conf) if conf is not None and np.isfinite(conf) else None
                            events_to_publish.append((
                                tracker_id, event_type, global_id,
                                (snap_crossing if ok_face else None) or self.person_snapshots.get(global_id) or self.person_snapshots.get(tracker_id),
                                crossed_at, line.line_id, detection_confidence,
                            ))

                        # "OK" no rótulo: este track já gerou uma passagem.
                        is_counted = tracker_id in evaluator.last_passage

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
                        # O rastreamento continua com a linha desativada.
                        self.global_tracker.set_visible(self.camera_id, visible_non_static_tids)

                    evaluator.expire(self.frame_index)
                    counts = evaluator.counts(active_ids)
                    self.armed = counts["armed"]
                    self.crossed = counts["crossed"]

                for t_id, ev_type, g_id, s_path, crossed_at, line_id, detection_confidence in events_to_publish:
                    self._publish_event(t_id, ev_type, g_id, snapshot_path=s_path,
                                        timestamp=crossed_at, line_id=line_id,
                                        confidence=detection_confidence)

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

                if self.overlay and self.presence is not None:
                    for x1, y1, x2, y2 in self.presence.confirmed_boxes():
                        cv2.rectangle(img, (int(x1), int(y1)), (int(x2), int(y2)), (255, 200, 0), 1)
                if self.overlay:
                    cv2.rectangle(img, (8, 8), (560 if self.presence is not None else 420, 74), (8, 17, 27), -1)
                    if self.counting:
                        header = f"PASSAGENS: {self.entries + self.exits}  ENTRADAS: {self.entries}  SAIDAS: {self.exits}"
                    else:
                        header = "LINHA DESATIVADA - SO RASTREAMENTO"
                    cv2.putText(img, header, (17, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (90, 220, 170), 2)
                    model_label = "SEGMENTACAO YOLO11" if "seg" in self.model_name.lower() else "DETECCAO YOLO11"
                    detail = f"{model_label}  |  DETECTADAS: {len(active_ids)}"
                    if self.presence is not None:
                        detail += f"  |  PRESENTES: {self.presence.count}"
                    cv2.putText(img, detail, (17, 58),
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
            if self.presence is not None:
                self.presence.stop()
            if reader is not None:
                reader.close()
            if self.global_tracker is not None:
                self.global_tracker.release_camera(self.camera_id)
            self.is_running = False
            if self.status != "error":
                self.status = "stopped"
            self._report_status()
