"""FastAPI - visão ao vivo com portal de entrada unidirecional."""
import os
import time
from typing import Dict, List, Optional
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, model_validator

from app.vision.pipeline import CameraStreamWorker
from app.vision.portal_worker import PortalWorker
from app.vision.portal_counter import validate_lines, DEFAULT_ENTRY, DEFAULT_CONFIRM

app = FastAPI(title="UEFlux IA - Monitoramento do Portal", version="1.1.0")
app.add_middleware(CORSMiddleware,
                   allow_origins=os.getenv("CORS_ORIGINS", "http://localhost:3000,http://localhost:5173").split(","),
                   allow_methods=["GET", "POST", "PUT"], allow_headers=["*"])

active_workers: Dict[str, CameraStreamWorker] = {}
portal_workers: Dict[str, PortalWorker] = {}
PORTAL_SOURCE_ENV = {
    "cam-porta-1": "PORTA_1_RTSP_URL",
    "cam-porta-2": "PORTA_2_RTSP_URL",
    "cam-porta-3": "PORTA_3_RTSP_URL",
}


class CameraStartRequest(BaseModel):
    camera_id: str
    rtsp_url: str
    line_start: Optional[List[int]] = None
    line_end: Optional[List[int]] = None
    entry_line: Optional[List[List[float]]] = None
    confirmation_line: Optional[List[List[float]]] = None
    roi: Optional[List[List[float]]] = None
    entry_from_side: int = 1
    model_name: Optional[str] = "yolo11n-seg.pt"
    confidence: Optional[float] = 0.40
    save_snapshots: Optional[bool] = True

    @model_validator(mode="after")
    def validate_counting_geometry(self):
        if (self.entry_line is None) != (self.confirmation_line is None):
            raise ValueError("entry_line e confirmation_line devem ser enviados juntos")
        if self.entry_line is None and (self.line_start is None or self.line_end is None):
            raise ValueError("informe as duas linhas direcionais ou a linha legada")
        if self.entry_from_side not in (-1, 1):
            raise ValueError("entry_from_side deve ser 1 ou -1")
        for name in ("entry_line", "confirmation_line"):
            line = getattr(self, name)
            if line is not None and (len(line) != 2 or any(len(point) != 2 for point in line)):
                raise ValueError(f"{name} deve conter dois pontos [x, y] normalizados")
        if self.roi is not None and (len(self.roi) < 3 or any(len(point) != 2 for point in self.roi)):
            raise ValueError("roi deve conter pelo menos três pontos [x, y] normalizados")
        return self


class PortalRequest(BaseModel):
    camera_id: str = Field(min_length=1, max_length=64)
    source: Optional[str] = None
    roi: List[List[float]] = Field(default_factory=lambda: [[.408,.78],[.569,.78],[.513,.47],[.443,.47]])
    entry_y: float = Field(default=.78, ge=0, le=1)
    confirm_y: float = Field(default=.71, ge=0, le=1)
    model_name: str = "yolo11n-seg.pt"
    confidence: float = Field(default=.20, ge=.1, le=.95)
    entry_line: Optional[List[List[float]]] = None
    confirmation_line: Optional[List[List[float]]] = None

    @model_validator(mode="after")
    def validate_portal_lines(self):
        if (self.entry_line is None) != (self.confirmation_line is None):
            raise ValueError("Defina ambas as linhas")
        if self.entry_line is not None:
            validate_lines(self.entry_line, self.confirmation_line)
        elif self.confirm_y >= self.entry_y:
            raise ValueError("Confirmação deve ficar acima da entrada")
        return self


class PortalGeometryRequest(BaseModel):
    entry_line: List[List[float]]
    confirmation_line: List[List[float]]

    @model_validator(mode="after")
    def validate_geometry(self):
        validate_lines(self.entry_line, self.confirmation_line)
        return self


@app.get("/health")
def health():
    return {
        "status": "online",
        "service": "UEFlux IA AI-Worker",
        "active_cameras": list(active_workers),
        "portal_cameras": list(portal_workers),
    }


@app.get("/cameras")
def list_cameras():
    return [worker.metrics() for worker in portal_workers.values()]


@app.get("/portal/configured-sources")
def configured_portal_sources():
    return {camera_id: bool(os.getenv(env_name)) for camera_id, env_name in PORTAL_SOURCE_ENV.items()}


@app.post("/cameras/start")
def start_camera(req: CameraStartRequest):
    existing = active_workers.get(req.camera_id)
    if existing and existing.is_running:
        return {"message": f"Câmera {req.camera_id} já está em execução."}
    worker = CameraStreamWorker(
        camera_id=req.camera_id,
        rtsp_url=req.rtsp_url,
        line_start=tuple(req.line_start) if req.line_start else (0, 0),
        line_end=tuple(req.line_end) if req.line_end else (1, 0),
        node_backend_url=os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events"),
        snapshots_dir=os.getenv("SNAPSHOTS_DIR", "../data/snapshots"),
        model_name=req.model_name or os.getenv("YOLO_MODEL", "yolo11n-seg.pt"),
        confidence=req.confidence or .40,
        save_snapshots=req.save_snapshots if req.save_snapshots is not None else True,
        entry_line=req.entry_line,
        confirmation_line=req.confirmation_line,
        roi=req.roi,
        entry_from_side=req.entry_from_side,
    )
    worker.start()
    active_workers[req.camera_id] = worker
    return {
        "status": "started",
        "camera_id": req.camera_id,
        "model": req.model_name or os.getenv("YOLO_MODEL", "yolo11n-seg.pt"),
        "counting_mode": "confirmed_directional_entry" if req.entry_line else "legacy_line",
    }


@app.post("/cameras/{camera_id}/stop")
def stop_camera(camera_id: str):
    worker = active_workers.get(camera_id)
    if not worker:
        raise HTTPException(status_code=404, detail="Câmera não encontrada nos workers ativos.")
    worker.stop()
    del active_workers[camera_id]
    return {"status": "stopped", "camera_id": camera_id}


@app.post("/portal/start")
def portal_start(req: PortalRequest):
    source = req.source or os.getenv(PORTAL_SOURCE_ENV.get(req.camera_id, ""), "")
    parsed = urlparse(source)
    if parsed.scheme not in ("rtsp", "rtmp", "http", "https", "file"):
        raise HTTPException(400, "Fonte de vídeo não configurada para esta câmera")
    if len(req.roi) < 3 or any(len(p) != 2 or any(not 0 <= c <= 1 for c in p) for p in req.roi):
        raise HTTPException(400, "ROI deve ser um polígono normalizado em [0,1]")
    old = portal_workers.get(req.camera_id)
    if old and old.is_running:
        if req.entry_line is not None and old.geometry() != {
            "entry_line": req.entry_line, "confirmation_line": req.confirmation_line
        }:
            old.update_geometry(req.entry_line, req.confirmation_line)
        return old.metrics()
    if old:
        old.stop()
    worker = PortalWorker(
        camera_id=req.camera_id, source=source,
        backend_url=os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events"),
        model=req.model_name, confidence=req.confidence,
        roi=req.roi, entry_y=req.entry_y, confirm_y=req.confirm_y,
        entry_line=req.entry_line or [[DEFAULT_ENTRY[0][0], req.entry_y], [DEFAULT_ENTRY[1][0], req.entry_y]],
        confirmation_line=req.confirmation_line or [[DEFAULT_CONFIRM[0][0], req.confirm_y], [DEFAULT_CONFIRM[1][0], req.confirm_y]])
    portal_workers[req.camera_id] = worker
    worker.start()
    return worker.metrics()


@app.put("/portal/{camera_id}/geometry")
def update_portal_geometry(camera_id: str, req: PortalGeometryRequest):
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    return {"geometry": worker.update_geometry(req.entry_line, req.confirmation_line),
            "entries": worker.entries, "message": "Geometria aplicada sem reiniciar a câmera"}


@app.get("/portal/{camera_id}/status")
def portal_status(camera_id: str):
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    return worker.metrics()


@app.get("/portal/{camera_id}/stream")
def portal_stream(camera_id: str):
    worker = portal_workers.get(camera_id)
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
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não encontrada")
    worker.stop()
    return worker.metrics()
