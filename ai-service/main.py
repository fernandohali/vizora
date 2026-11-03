"""FastAPI - visão ao vivo com portal de entrada unidirecional."""
import os
import time
from typing import Dict, List, Optional
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.vision.portal_worker import PortalWorker

app = FastAPI(title="UEFlux IA - Monitoramento do Portal", version="1.1.0")
app.add_middleware(CORSMiddleware,
                   allow_origins=os.getenv("CORS_ORIGINS", "http://localhost:3000,http://localhost:5173").split(","),
                   allow_methods=["GET", "POST"], allow_headers=["*"])

active_workers: Dict[str, PortalWorker] = {}


class PortalRequest(BaseModel):
    camera_id: str = Field(min_length=1, max_length=64)
    source: str = Field(min_length=5)
    roi: List[List[float]] = Field(default_factory=lambda: [[.401,.96],[.582,.96],[.515,.40],[.435,.40]])
    entry_y: float = Field(default=.78, ge=0, le=1)
    confirm_y: float = Field(default=.65, ge=0, le=1)
    model_name: str = "yolov8n.pt"
    confidence: float = Field(default=.38, ge=.1, le=.95)


@app.get("/health")
def health():
    return {"status": "online", "active_cameras": list(active_workers)}


@app.get("/cameras")
def list_cameras():
    return [worker.metrics() for worker in active_workers.values()]


@app.post("/portal/start")
def portal_start(req: PortalRequest):
    parsed = urlparse(req.source)
    if parsed.scheme not in ("rtsp", "rtmp", "http", "https", "file"):
        raise HTTPException(400, "Fonte deve ser uma URL válida")
    if len(req.roi) < 3 or any(len(p) != 2 or any(not 0 <= c <= 1 for c in p) for p in req.roi):
        raise HTTPException(400, "ROI deve ser um polígono normalizado em [0,1]")
    if req.confirm_y >= req.entry_y:
        raise HTTPException(400, "Confirmação deve ficar acima da linha de entrada")
    old = active_workers.get(req.camera_id)
    if old:
        old.stop()
    worker = PortalWorker(
        camera_id=req.camera_id, source=req.source,
        backend_url=os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events"),
        model=req.model_name, confidence=req.confidence,
        roi=req.roi, entry_y=req.entry_y, confirm_y=req.confirm_y)
    active_workers[req.camera_id] = worker
    worker.start()
    return worker.metrics()


@app.get("/portal/{camera_id}/status")
def portal_status(camera_id: str):
    worker = active_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    return worker.metrics()


@app.get("/portal/{camera_id}/stream")
def portal_stream(camera_id: str):
    worker = active_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    def frames():
        last_index = -1
        while worker.is_running:
            frame, index = worker.snapshot()
            if frame is not None and index != last_index:
                last_index = index
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + frame + b"\r\n"
            else:
                time.sleep(.08)
    return StreamingResponse(frames(), media_type="multipart/x-mixed-replace; boundary=frame",
                             headers={"Cache-Control": "no-store"})


@app.post("/portal/{camera_id}/stop")
def portal_stop(camera_id: str):
    worker = active_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não encontrada")
    worker.stop()
    return worker.metrics()
