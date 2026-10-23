from fastapi import FastAPI, HTTPException, BackgroundTasks
from pydantic import BaseModel
from typing import List, Dict, Optional
import os

from app.vision.pipeline import CameraStreamWorker

app = FastAPI(
    title="UEFlux IA - Motor de Inteligência Artificial",
    description="Microserviço de Visão Computacional (YOLO + ByteTrack + LineZone) para a UESB",
    version="1.0.0"
)

# Dicionário de workers ativos indexados por camera_id
active_workers: Dict[str, CameraStreamWorker] = {}

class CameraStartRequest(BaseModel):
    camera_id: str
    rtsp_url: str
    line_start: List[int] # [x, y]
    line_end: List[int]   # [x, y]
    model_name: Optional[str] = "yolov8n.pt"
    confidence: Optional[float] = 0.40
    save_snapshots: Optional[bool] = True

@app.get("/health")
def health():
    return {
        "status": "online",
        "service": "UEFlux IA AI-Worker",
        "active_cameras": list(active_workers.keys())
    }

@app.post("/cameras/start")
def start_camera(req: CameraStartRequest):
    if req.camera_id in active_workers and active_workers[req.camera_id].is_running:
        return {"message": f"Câmera {req.camera_id} já está em execução."}

    backend_url = os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events")
    snapshots_dir = os.getenv("SNAPSHOTS_DIR", "../data/snapshots")

    worker = CameraStreamWorker(
        camera_id=req.camera_id,
        rtsp_url=req.rtsp_url,
        line_start=tuple(req.line_start),
        line_end=tuple(req.line_end),
        node_backend_url=backend_url,
        snapshots_dir=snapshots_dir,
        model_name=req.model_name,
        confidence=req.confidence,
        save_snapshots=req.save_snapshots
    )

    worker.start()
    active_workers[req.camera_id] = worker

    return {
        "status": "started",
        "camera_id": req.camera_id,
        "model": req.model_name
    }

@app.post("/cameras/{camera_id}/stop")
def stop_camera(camera_id: str):
    if camera_id not in active_workers:
        raise HTTPException(status_code=404, detail="Câmera não encontrada nos workers ativos.")

    worker = active_workers[camera_id]
    worker.stop()
    del active_workers[camera_id]

    return {"status": "stopped", "camera_id": camera_id}
