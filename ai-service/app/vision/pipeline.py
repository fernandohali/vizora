"""Camera ingestion, person tracking, and directional entry event dispatch."""

import time
import threading
from datetime import datetime
from pathlib import Path
from typing import Optional, Sequence, Tuple

import cv2
import numpy as np
import requests
import supervision as sv
from ultralytics import YOLO

from app.vision.directional_counter import DirectionalEntryCounter, Line, Point


class CameraStreamWorker:
    def __init__(
        self,
        camera_id: str,
        rtsp_url: str,
        line_start: Tuple[int, int] = (0, 0),
        line_end: Tuple[int, int] = (1, 0),
        node_backend_url: str = "http://localhost:4000/api/events",
        snapshots_dir: str = "./data/snapshots",
        model_name: str = "yolo11n-seg.pt",
        confidence: float = 0.40,
        save_snapshots: bool = True,
        entry_line: Optional[Sequence[Sequence[float]]] = None,
        confirmation_line: Optional[Sequence[Sequence[float]]] = None,
        roi: Optional[Sequence[Sequence[float]]] = None,
        entry_from_side: int = 1,
    ):
        self.camera_id = camera_id
        self.source_url = rtsp_url
        self.line_start = sv.Point(*line_start)
        self.line_end = sv.Point(*line_end)
        self.node_backend_url = node_backend_url
        self.snapshots_dir = Path(snapshots_dir)
        self.model_name = model_name
        self.confidence = confidence
        self.save_snapshots = save_snapshots
        self.entry_line_config = entry_line
        self.confirmation_line_config = confirmation_line
        self.roi_config = roi
        self.entry_from_side = entry_from_side
        self.directional_counter: Optional[DirectionalEntryCounter] = None

        self.snapshots_dir.mkdir(parents=True, exist_ok=True)
        self.is_running = False
        self.thread: Optional[threading.Thread] = None

        print(f"[{self.camera_id}] Carregando modelo {self.model_name}...")
        self.model = YOLO(self.model_name)
        self.tracker = sv.ByteTrack()
        self.line_zone = sv.LineZone(start=self.line_start, end=self.line_end)
        self.prev_in = 0
        self.prev_out = 0

    @staticmethod
    def _scaled_point(point: Sequence[float], width: int, height: int) -> Point:
        return (round(float(point[0]) * width), round(float(point[1]) * height))

    def _initialize_directional_counter(self, frame: np.ndarray) -> None:
        if self.entry_line_config is None or self.confirmation_line_config is None:
            return
        height, width = frame.shape[:2]
        entry_line: Line = tuple(self._scaled_point(point, width, height) for point in self.entry_line_config)  # type: ignore[assignment]
        confirmation_line: Line = tuple(self._scaled_point(point, width, height) for point in self.confirmation_line_config)  # type: ignore[assignment]
        roi = None
        if self.roi_config:
            roi = [self._scaled_point(point, width, height) for point in self.roi_config]
        self.directional_counter = DirectionalEntryCounter(
            entry_line=entry_line,
            confirmation_line=confirmation_line,
            roi=roi,
            from_side=self.entry_from_side,
        )

    def start(self):
        if self.is_running:
            return
        self.is_running = True
        self.thread = threading.Thread(target=self._run_loop, daemon=True)
        self.thread.start()
        print(f"[{self.camera_id}] Pipeline de contagem iniciado.")

    def stop(self):
        self.is_running = False
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=2.0)
        print(f"[{self.camera_id}] Pipeline finalizado.")

    def _save_snapshot(self, frame: np.ndarray, event_type: str, tracker_id: Optional[int]) -> str:
        timestamp_str = datetime.utcnow().strftime("%Y%m%d_%H%M%S_%f")[:19]
        filename = f"{self.camera_id}_{event_type}_{timestamp_str}.jpg"
        filepath = self.snapshots_dir / filename
        cv2.imwrite(str(filepath), frame, [cv2.IMWRITE_JPEG_QUALITY, 95])
        return f"/snapshots/{filename}"

    def _dispatch_event(self, event_type: str, tracker_id: Optional[int], snapshot_url: Optional[str]):
        payload = {
            "cameraId": self.camera_id,
            "trackerId": tracker_id,
            "eventType": event_type,
            "confidence": self.confidence,
            "snapshotPath": snapshot_url,
            "timestamp": datetime.utcnow().isoformat(),
        }
        try:
            requests.post(self.node_backend_url, json=payload, timeout=1.5)
            print(f"[{self.camera_id}] Evento {event_type} (ID #{tracker_id}) enviado ao backend.")
        except Exception as error:
            print(f"[{self.camera_id}] Aviso: falha ao enviar evento ao backend ({error})")

    def _open_capture(self) -> cv2.VideoCapture:
        source = self.source_url
        if "youtube.com/" in source or "youtu.be/" in source:
            try:
                import yt_dlp

                options = {"format": "best[ext=mp4]/best", "quiet": True, "no_warnings": True, "noplaylist": True}
                with yt_dlp.YoutubeDL(options) as ydl:
                    info = ydl.extract_info(source, download=False)
                source = info.get("url")
                if not source:
                    raise RuntimeError("yt-dlp não retornou URL de mídia para esta transmissão")
            except Exception as error:
                print(f"[{self.camera_id}] Falha ao resolver transmissão do YouTube: {error}")
                return cv2.VideoCapture()
        return cv2.VideoCapture(source)

    def _run_loop(self):
        cap = self._open_capture()
        while self.is_running and not cap.isOpened():
            print(f"[{self.camera_id}] Fluxo indisponível; nova tentativa em 5 segundos.")
            time.sleep(5.0)
            cap = self._open_capture()

        while self.is_running:
            ret, frame = cap.read()
            if not ret or frame is None:
                cap.release()
                time.sleep(1.0)
                cap = self._open_capture()
                continue

            if self.directional_counter is None:
                self._initialize_directional_counter(frame)

            results = self.model(frame, classes=[0], conf=self.confidence, verbose=False)[0]
            detections = sv.Detections.from_ultralytics(results)
            tracked = self.tracker.update_with_detections(detections)

            if self.directional_counter is not None:
                self.directional_counter.advance_frame()
                if tracked.tracker_id is not None:
                    for box, mask, conf, _, track_id, _ in tracked:
                        if track_id is None:
                            continue
                        x1, y1, x2, y2 = map(int, box)
                        if mask is not None and mask.any():
                            ys, xs = np.where(mask)
                            y_max = int(ys.max())
                            bottom_xs = xs[ys >= y_max - 4]
                            x_center = int(np.mean(bottom_xs)) if len(bottom_xs) > 0 else (x1 + x2) // 2
                            foot = (x_center, y_max)
                        else:
                            foot = ((x1 + x2) // 2, y2)
                        if self.directional_counter.update(int(track_id), foot):
                            snapshot = self._save_snapshot(frame, "ENTRY", int(track_id)) if self.save_snapshots else None
                            self._dispatch_event("ENTRY", int(track_id), snapshot)
                continue

            # Legacy compatibility for cameras configured with one bidirectional line.
            self.line_zone.trigger(tracked)
            if self.line_zone.in_count > self.prev_in:
                difference = self.line_zone.in_count - self.prev_in
                self.prev_in = self.line_zone.in_count
                snapshot = self._save_snapshot(frame, "ENTRY", None) if self.save_snapshots else None
                for _ in range(difference):
                    self._dispatch_event("ENTRY", None, snapshot)
            if self.line_zone.out_count > self.prev_out:
                difference = self.line_zone.out_count - self.prev_out
                self.prev_out = self.line_zone.out_count
                snapshot = self._save_snapshot(frame, "EXIT", None) if self.save_snapshots else None
                for _ in range(difference):
                    self._dispatch_event("EXIT", None, snapshot)

        cap.release()
