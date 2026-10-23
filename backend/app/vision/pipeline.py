"""
UEFlux IA - Pipeline de Visão Computacional
Módulo responsável por:
1. Captura de fluxo RTSP/Vídeo
2. Detecção de pessoas (YOLOv8/v11 - classe 'person')
3. Rastreamento de trajetórias (ByteTrack)
4. Linha de contagem virtual (LineZone Crossing: Entrada vs Saída)
5. Salvamento de snapshots do evento
"""

import cv2
import numpy as np
from pathlib import Path
from datetime import datetime
from typing import Optional, Callable

class VideoStreamProcessor:
    def __init__(
        self,
        camera_id: str,
        rtsp_url: str,
        line_start: tuple[int, int],
        line_end: tuple[int, int],
        model_name: str = "yolov8n.pt",
        confidence: float = 0.45,
        on_event_detected: Optional[Callable] = None
    ):
        self.camera_id = camera_id
        self.rtsp_url = rtsp_url
        self.line_start = line_start
        self.line_end = line_end
        self.confidence = confidence
        self.on_event_detected = on_event_detected
        self.is_running = False

    def start(self):
        """Inicia o loop de captura e inferência"""
        self.is_running = True
        # Nota: Será integrado com ultralytics.YOLO e supervision.LineZone
        # em modo de background worker / multiprocessing

    def stop(self):
        """Finaliza o processamento"""
        self.is_running = False
