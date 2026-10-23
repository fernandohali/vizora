"""
UEFlux IA - Motor de Inteligência Artificial e Visão Computacional
Integração: OpenCV + Ultralytics YOLO + ByteTrack + Supervision (LineZone)
Dispara eventos com snapshot para o Backend Node.js
"""

import cv2
import time
import requests
import numpy as np
from pathlib import Path
from datetime import datetime
import threading
from typing import Optional, Tuple

import supervision as sv
from ultralytics import YOLO

class CameraStreamWorker:
    def __init__(
        self,
        camera_id: str,
        rtsp_url: str,
        line_start: Tuple[int, int],
        line_end: Tuple[int, int],
        node_backend_url: str = "http://localhost:4000/api/events",
        snapshots_dir: str = "./data/snapshots",
        model_name: str = "yolov8n.pt", # ou yolov26n.pt / yolov11n.pt
        confidence: float = 0.40,
        save_snapshots: bool = True
    ):
        self.camera_id = camera_id
        self.rtsp_url = rtsp_url
        self.line_start = sv.Point(*line_start)
        self.line_end = sv.Point(*line_end)
        self.node_backend_url = node_backend_url
        self.snapshots_dir = Path(snapshots_dir)
        self.model_name = model_name
        self.confidence = confidence
        self.save_snapshots = save_snapshots

        self.snapshots_dir.mkdir(parents=True, exist_ok=True)
        self.is_running = False
        self.thread: Optional[threading.Thread] = None

        # Inicializa o modelo YOLO e o rastreador ByteTrack
        print(f"[{self.camera_id}] Carregando modelo {self.model_name}...")
        self.model = YOLO(self.model_name)
        self.tracker = sv.ByteTrack()

        # Linha virtual de contagem bidirecional
        self.line_zone = sv.LineZone(start=self.line_start, end=self.line_end)
        self.prev_in = 0
        self.prev_out = 0

    def start(self):
        """Inicia o processamento em uma thread assíncrona dedicada"""
        if self.is_running:
            return
        self.is_running = True
        self.thread = threading.Thread(target=self._run_loop, daemon=True)
        self.thread.start()
        print(f"[{self.camera_id}] Pipeline de contagem iniciado.")

    def stop(self):
        """Para a thread de processamento"""
        self.is_running = False
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=2.0)
        print(f"[{self.camera_id}] Pipeline finalizado.")

    def _save_snapshot(self, frame: np.ndarray, event_type: str, tracker_id: Optional[int]) -> str:
        timestamp_str = datetime.utcnow().strftime("%Y%m%d_%H%M%S_%f")[:19]
        filename = f"{self.camera_id}_{event_type}_{timestamp_str}.jpg"
        filepath = self.snapshots_dir / filename
        cv2.imwrite(str(filepath), frame, [cv2.IMWRITE_JPEG_QUALITY, 85])
        return f"/snapshots/{filename}"

    def _dispatch_event(self, event_type: str, tracker_id: Optional[int], snapshot_url: Optional[str]):
        payload = {
            "cameraId": self.camera_id,
            "trackerId": tracker_id,
            "eventType": event_type,
            "confidence": self.confidence,
            "snapshotPath": snapshot_url,
            "timestamp": datetime.utcnow().isoformat()
        }
        try:
            requests.post(self.node_backend_url, json=payload, timeout=1.5)
            print(f"[{self.camera_id}] ➔ Evento {event_type} (ID #{tracker_id}) enviado ao backend.")
        except Exception as e:
            print(f"[{self.camera_id}] Aviso: Falha ao enviar evento para o backend ({e})")

    def _run_loop(self):
        cap = cv2.VideoCapture(self.rtsp_url)
        if not cap.isOpened():
            print(f"[{self.camera_id}] Erro: Não foi possível abrir o fluxo {self.rtsp_url}")
            self.is_running = False
            return

        while self.is_running:
            ret, frame = cap.read()
            if not ret or frame is None:
                # Tenta reconectar em caso de queda de RTSP
                time.sleep(1.0)
                continue

            # 1. Inferência YOLO (filtrando apenas classe 0 = person)
            results = self.model(frame, classes=[0], conf=self.confidence, verbose=False)[0]
            detections = sv.Detections.from_ultralytics(results)

            # 2. Rastreamento temporal com ByteTrack
            tracked_detections = self.tracker.update_with_detections(detections)

            # 3. Verificação de cruzamento da linha virtual LineZone
            cross_in, cross_out = self.line_zone.trigger(tracked_detections)

            # Trata eventos de Entrada (IN)
            if self.line_zone.in_count > self.prev_in:
                diff = self.line_zone.in_count - self.prev_in
                self.prev_in = self.line_zone.in_count
                
                snapshot_url = None
                if self.save_snapshots:
                    snapshot_url = self._save_snapshot(frame, "ENTRY", None)

                for _ in range(diff):
                    self._dispatch_event("ENTRY", None, snapshot_url)

            # Trata eventos de Saída (OUT)
            if self.line_zone.out_count > self.prev_out:
                diff = self.line_zone.out_count - self.prev_out
                self.prev_out = self.line_zone.out_count

                snapshot_url = None
                if self.save_snapshots:
                    snapshot_url = self._save_snapshot(frame, "EXIT", None)

                for _ in range(diff):
                    self._dispatch_event("EXIT", None, snapshot_url)

        cap.release()
