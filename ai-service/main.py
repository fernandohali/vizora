"""FastAPI - visão ao vivo com portal de entrada unidirecional."""
import os
import time
import json
from pathlib import Path
from typing import Dict, List, Optional
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, model_validator

from app.vision.pipeline import CameraStreamWorker
from app.vision.portal_worker import PortalWorker
from app.vision.portal_counter import validate_lines, DEFAULT_ENTRY, DEFAULT_CONFIRM
from app.vision.global_tracking import tracker_from_env

app = FastAPI(title="UEFlux IA - Monitoramento do Portal", version="1.1.0")
app.add_middleware(CORSMiddleware,
                   allow_origins=os.getenv("CORS_ORIGINS", "http://localhost:3000,http://localhost:5173").split(","),
                   allow_methods=["GET", "POST", "PUT"], allow_headers=["*"])

active_workers: Dict[str, CameraStreamWorker] = {}
portal_workers: Dict[str, PortalWorker] = {}
global_tracker = tracker_from_env()
PORTAL_SOURCE_ENV = {
    "cam-porta-1": "PORTA_1_RTSP_URL",
    "cam-porta-2": "PORTA_2_RTSP_URL",
    "cam-porta-3": "PORTA_3_RTSP_URL",
}

DEFAULT_CAMERA_GEOMETRIES: Dict[str, Dict[str, List[List[float]]]] = {
    "cam-porta-1": {
        "entry_line": [[0.9562, 0.6494], [0.7045, 0.5188]],
        "confirmation_line": [[0.9113, 0.5012], [0.8523, 0.5041]],
    },
    "cam-porta-2": {
        "entry_line": [[0.0049, 0.2178], [0.1914, 0.1809]],
        "confirmation_line": [[0.0, 0.331], [0.3361, 0.6327]],
    },
    "cam-porta-3": {
        "entry_line": [[0.3412, 0.3768], [0.4847, 0.4108]],
        "confirmation_line": [[0.2994, 0.4756], [0.4907, 0.5355]],
    },
}


def _geometry_store_path() -> Path:
    return Path(os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots")) / "portal_geometries.json"


def _load_saved_geometries() -> Dict[str, Dict[str, List[List[float]]]]:
    merged = {k: dict(v) for k, v in DEFAULT_CAMERA_GEOMETRIES.items()}
    path = _geometry_store_path()
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                for cam_id, geom in data.items():
                    if isinstance(geom, dict) and "entry_line" in geom and "confirmation_line" in geom:
                        merged[cam_id] = geom
        except Exception:
            pass
    return merged


def _save_camera_geometry(
    camera_id: str,
    entry_line: List[List[float]],
    confirmation_line: List[List[float]],
    source: Optional[str] = None,
) -> None:
    try:
        current = _load_saved_geometries()
        prev = current.get(camera_id, {})
        resolved_source = source if source else prev.get("source")
        entry_data = {"entry_line": entry_line, "confirmation_line": confirmation_line}
        if resolved_source:
            entry_data["source"] = resolved_source
        current[camera_id] = entry_data
        path = _geometry_store_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(current, indent=2), encoding="utf-8")
    except Exception:
        pass


def _portal_sources() -> Dict[str, str]:
    """Fonte de cada camera do portal: variavel PORTA_N_RTSP_URL das portas fixas
    ou o campo source salvo em portal_geometries.json (inclui cameras extras)."""
    saved = _load_saved_geometries()
    sources: Dict[str, str] = {}
    for cam_id in list(PORTAL_SOURCE_ENV) + [c for c in saved if c not in PORTAL_SOURCE_ENV]:
        env_name = PORTAL_SOURCE_ENV.get(cam_id, "")
        src = (os.getenv(env_name, "").strip() if env_name else "") or str(saved.get(cam_id, {}).get("source", "")).strip()
        sources[cam_id] = src
    return sources


@app.on_event("startup")
def auto_start_configured_portals():
    saved_geoms = _load_saved_geometries()
    for cam_id, source in _portal_sources().items():
        geom = saved_geoms.get(cam_id, {})
        if not source or cam_id in portal_workers:
            continue
        entry_line = geom.get("entry_line") or [[DEFAULT_ENTRY[0][0], 0.78], [DEFAULT_ENTRY[1][0], 0.78]]
        confirmation_line = geom.get("confirmation_line") or [[DEFAULT_CONFIRM[0][0], 0.71], [DEFAULT_CONFIRM[1][0], 0.71]]
        worker = PortalWorker(
            camera_id=cam_id,
            source=source,
            backend_url=os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events"),
            model="yolo11n-seg.pt",
            confidence=0.20,
            entry_line=entry_line,
            confirmation_line=confirmation_line,
            global_tracker=global_tracker,
        )
        portal_workers[cam_id] = worker
        worker.start()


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


class TrackingResolutionRequest(BaseModel):
    camera_id: str
    tracker_id: int
    global_id: Optional[str] = None  # Omit to confirm a new person.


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


@app.get("/cameras/{camera_id}")
def get_camera_status(camera_id: str):
    worker = portal_workers.get(camera_id) or active_workers.get(camera_id)
    if not worker:
        return {
            "camera_id": camera_id,
            "running": False,
            "status": "offline",
            "people_visible": 0,
            "entries": 0,
            "exits": 0,
            "passages": 0,
            "fps": 0,
        }
    return worker.metrics()


@app.post("/tracking/reset")
def reset_tracking():
    global_tracker.reset()
    for worker in portal_workers.values():
        with worker.geometry_lock:
            worker.global_ids.clear()
            worker.recent_tracks.clear()
            worker.person_snapshots.clear()
            worker.last_encoded.clear()
            worker.pending_passages.clear()
    return {"message": "Sessão de rastreamento reiniciada com sucesso."}


@app.get('/tracking')
def tracking_status():
    return global_tracker.snapshot()


@app.get('/tracking/people')
def tracking_people():
    return global_tracker.get_people()


@app.post('/tracking/people/{global_id}/remove')
@app.delete('/tracking/people/{global_id}')
def remove_tracked_person(global_id: str):
    removed = global_tracker.remove_person(global_id)
    for worker in portal_workers.values():
        with worker.geometry_lock:
            to_del = [tid for tid, gid in worker.global_ids.items() if gid == global_id]
            for tid in to_del:
                del worker.global_ids[tid]
            worker.person_snapshots.pop(global_id, None)
    return {'status': 'removed', 'global_id': global_id, 'success': removed}


@app.get('/training/status')
def get_training_status():
    from app.training.train_yolo import prepare_yolo_dataset
    meta_path = Path(os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots")) / "training_negatives.json"
    negatives = []
    if meta_path.exists():
        try:
            negatives = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            pass
    dataset_prep = prepare_yolo_dataset(base_dir=os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots"))
    return {
        "status": "ready" if len(negatives) > 0 else "awaiting_samples",
        "total_negatives": len(negatives),
        "dataset": dataset_prep,
        "samples": negatives[-20:]
    }


@app.post('/training/start')
def start_ai_training():
    from app.training.train_yolo import train_background_calibration
    try:
        result = train_background_calibration(epochs=3)
        return {"success": True, "result": result}
    except Exception as exc:
        return {"success": False, "error": str(exc)}


@app.post('/tracking/resolve')
def resolve_tracking(req: TrackingResolutionRequest):
    try:
        global_id = global_tracker.resolve(req.camera_id, req.tracker_id, req.global_id)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    worker = portal_workers.get(req.camera_id)
    events = worker.apply_resolution(req.tracker_id, global_id) if worker else []
    return {'global_id': global_id, 'counted_events': events}


@app.get("/portal/configured-sources")
def configured_portal_sources():
    return {camera_id: bool(source) for camera_id, source in _portal_sources().items()}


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
    saved_geom = _load_saved_geometries().get(req.camera_id, {})
    source = req.source or os.getenv(PORTAL_SOURCE_ENV.get(req.camera_id, ""), "") or str(saved_geom.get("source", ""))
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
            _save_camera_geometry(req.camera_id, req.entry_line, req.confirmation_line, source=source)
        return old.metrics()
    if old:
        old.stop()
    resolved_entry = req.entry_line or saved_geom.get("entry_line") or [[DEFAULT_ENTRY[0][0], req.entry_y], [DEFAULT_ENTRY[1][0], req.entry_y]]
    resolved_confirm = req.confirmation_line or saved_geom.get("confirmation_line") or [[DEFAULT_CONFIRM[0][0], req.confirm_y], [DEFAULT_CONFIRM[1][0], req.confirm_y]]
    _save_camera_geometry(req.camera_id, resolved_entry, resolved_confirm, source=source)
    worker = PortalWorker(
        camera_id=req.camera_id, source=source,
        backend_url=os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events"),
        model=req.model_name, confidence=req.confidence,
        roi=req.roi, entry_y=req.entry_y, confirm_y=req.confirm_y,
        entry_line=resolved_entry,
        confirmation_line=resolved_confirm,
        global_tracker=global_tracker,
    )
    portal_workers[req.camera_id] = worker
    worker.start()
    return worker.metrics()


@app.put("/portal/{camera_id}/geometry")
def update_portal_geometry(camera_id: str, req: PortalGeometryRequest):
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    updated_geom = worker.update_geometry(req.entry_line, req.confirmation_line)
    _save_camera_geometry(camera_id, req.entry_line, req.confirmation_line)
    return {"geometry": updated_geom,
            "entries": worker.entries, "message": "Geometria aplicada sem reiniciar a câmera"}


@app.get("/portal/{camera_id}/status")
def portal_status(camera_id: str):
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    return worker.metrics()


@app.get("/portal/{camera_id}/stream")
def portal_stream(camera_id: str, quality: int = Query(default=95, ge=70, le=100)):
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    def frames():
        last_index = -1
        while worker.is_running:
            frame, index = worker.snapshot(quality)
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
