"""FastAPI - visão ao vivo com portal de entrada unidirecional."""
import os
import time
import json
from pathlib import Path
from typing import Dict, List, Optional
from urllib.parse import urlparse

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, model_validator

from app.vision.pipeline import CameraStreamWorker
from app.vision.portal_worker import PortalWorker
from app.vision.presence import presence_total_excluded, summarize_presence
from app.vision.portal_counter import validate_lines, DEFAULT_ENTRY, DEFAULT_CONFIRM
from app.vision.global_tracking import tracker_from_env
from app.vision.face_quality import assess_face_quality
from app.vision.face_validation import AuthorizedIdentity, ValidationPolicy
from app.vision.face_worker import AsyncFaceProcessor, FaceProcessedResult
from app.vision.passage_rules import LineConfig
from app.services.outbox import Outbox, backend_base_url, default_outbox_path
from app.services import line_sync

app = FastAPI(title="UEFlux IA - Monitoramento do Portal", version="1.1.0")
app.add_middleware(CORSMiddleware,
                   allow_origins=os.getenv("CORS_ORIGINS", "http://localhost:3000,http://localhost:5173").split(","),
                   allow_methods=["GET", "POST", "PUT"], allow_headers=["*"])

active_workers: Dict[str, CameraStreamWorker] = {}
portal_workers: Dict[str, PortalWorker] = {}
global_tracker = tracker_from_env()
outbox = Outbox(default_outbox_path())
_last_ai_sync_state: Dict[str, tuple] = {}


def _ai_headers() -> Dict[str, str]:
    token = os.getenv("UEFLUX_AI_SERVICE_TOKEN", "").strip()
    return {"X-AI-Service-Token": token} if token else {}


def _save_face_crop_to_disk(crop_bgr, camera_id: str, tracker_id: int, box, quality) -> Optional[str]:
    try:
        import cv2

        h, w = crop_bgr.shape[:2]
        x1, y1, x2, y2 = box
        bw = max(16, x2 - x1)
        bh = max(18, y2 - y1)
        pw = max(56, int(bw * 1.8))
        ph = max(68, int(pw * 1.15))
        cx = 0.5 * (x1 + x2)
        cy = 0.5 * (y1 + y2)
        px1 = max(0, int(cx - pw * 0.5))
        py1 = max(0, int(cy - ph * 0.44))
        px2 = min(w, px1 + pw)
        py2 = min(h, py1 + ph)
        if px2 - px1 < 32 or py2 - py1 < 36:
            return None
        portrait = crop_bgr[py1:py2, px1:px2]
        snap_dir = Path(os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots"))
        snap_dir.mkdir(parents=True, exist_ok=True)
        safe_cam = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(camera_id))
        filename = f"face_{safe_cam}_t{tracker_id}_{int(time.time() * 1000)}.jpg"
        target = snap_dir / filename
        if not cv2.imwrite(str(target), portrait, [cv2.IMWRITE_JPEG_QUALITY, 92]):
            return None
        return f"/snapshots/{filename}"
    except Exception:
        return None


def _on_face_processed(res: FaceProcessedResult) -> None:
    if os.getenv("AI_NOTIFY_DISABLED") == "1":
        return
    try:
        import requests

        out = res.outcome
        key = res.track_key
        sig = (out.state, out.frames_evaluated, bool(res.sample_image_path))
        if not res.informative and _last_ai_sync_state.get(key) == sig:
            return
        _last_ai_sync_state[key] = sig
        if len(_last_ai_sync_state) > 2000:
            _last_ai_sync_state.clear()

        person = global_tracker.people.get(res.track_key)
        base = backend_base_url()
        payload = {
            "trackingGlobalId": res.track_key,
            "displayCode": res.track_key,
            "proposedState": out.state,
            "cameraId": res.camera_id,
            "entered": bool(person.get("entered")) if person else False,
            "passagesCount": int(person.get("visits", 0)) if person else 0,
            "bestQualityScore": out.best_quality_score,
            "bestSnapshotPath": out.best_image_path,
            "isDuplicateSuspect": bool(person.get("is_duplicate_suspect")) if person else False,
            "duplicateSuspectGroupId": person.get("duplicate_of") if person else None,
        }
        if res.quality is not None and (res.informative or res.sample_image_path):
            q_dict = res.quality.to_payload()
            payload["sample"] = {
                "cameraId": res.camera_id,
                "trackerId": res.tracker_id,
                "imagePath": res.sample_image_path,
                "status": res.sample_status,
                "qualityScore": q_dict["qualityScore"],
                "detectionScore": q_dict["detectionScore"],
                "sharpness": q_dict["sharpness"],
                "resolutionW": q_dict["resolutionW"],
                "resolutionH": q_dict["resolutionH"],
                "brightness": q_dict["brightness"],
                "contrast": q_dict["contrast"],
                "headYaw": q_dict["headYaw"],
                "headPitch": q_dict["headPitch"],
                "headRoll": q_dict["headRoll"],
                "occlusionScore": q_dict["occlusionScore"],
                "visibilityRatio": q_dict["visibilityRatio"],
                "rejectionReasons": q_dict["rejectionReasons"],
                "embedding": [round(float(x), 6) for x in res.embedding.tolist()] if res.embedding is not None else None,
                "embeddingModel": face_processor.engine.recognizer_model if res.embedding is not None else None,
            }
        if out.candidate is not None:
            payload["match"] = {
                "candidatePersonId": out.candidate.person_id,
                "candidateTrackingGlobalId": out.candidate.tracking_global_id,
                "score": out.match_score,
                "threshold": out.confirm_threshold,
                "margin": out.margin,
                "framesEvaluated": out.frames_evaluated,
                "consistencyScore": out.intra_track_consistency,
                "ambiguous": out.ambiguous,
                "evidence": {
                    "divergent": out.divergent,
                    "temporalSpanS": out.temporal_span_s,
                    "runnerUpId": out.runner_up.person_id if out.runner_up else None,
                    "runnerUpScore": out.runner_up.score if out.runner_up else None,
                },
            }
        requests.post(f"{base}/api/biometrics/ai-sync", json=payload, headers=_ai_headers(), timeout=1.5)
    except Exception:
        pass


face_processor = AsyncFaceProcessor(
    max_queue_size=int(os.getenv("UEFLUX_FACE_QUEUE_SIZE", "48")),
    min_track_interval_s=float(os.getenv("UEFLUX_FACE_SAMPLE_INTERVAL", "0.75")),
    snapshot_saver=_save_face_crop_to_disk,
    result_callback=_on_face_processed,
    start_thread=False,
)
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
        entry_data = {k: v for k, v in prev.items() if k not in ("entry_line", "confirmation_line", "source")}
        entry_data.update(entry_line=entry_line, confirmation_line=confirmation_line)
        if resolved_source:
            entry_data["source"] = resolved_source
        current[camera_id] = entry_data
        path = _geometry_store_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(current, indent=2), encoding="utf-8")
    except Exception:
        pass


def _camera_options(camera_id: str) -> Dict[str, bool]:
    saved = _load_saved_geometries().get(camera_id, {})
    counting = bool(saved.get("counting", True))
    overlay = bool(saved.get("overlay", True))
    # Antes, contagem e overlay desligados significavam "só vídeo, sem IA".
    # Esse caso vira analysis=False para não aumentar o uso de CPU.
    analysis = bool(saved.get("analysis", counting or overlay))
    # enabled=False: câmera desligada pelo operador (sem vídeo, sem IA, fora do painel).
    enabled = bool(saved.get("enabled", True))
    return {"counting": counting, "overlay": overlay, "analysis": analysis, "enabled": enabled}


WORKER_OPTION_KEYS = ("counting", "overlay", "analysis")


def _worker_options(options: Dict[str, bool]) -> Dict[str, bool]:
    return {key: options[key] for key in WORKER_OPTION_KEYS}


def _camera_enabled(camera_id: str) -> bool:
    return _camera_options(camera_id)["enabled"]


def _backend_camera_exists(camera_id: str) -> bool:
    """Câmeras cadastradas podem ser desligadas mesmo antes de configurar uma fonte."""
    import requests
    try:
        response = requests.get(f"{backend_base_url()}/api/cameras", timeout=3)
        response.raise_for_status()
        cameras = response.json()
        return isinstance(cameras, list) and any(
            isinstance(camera, dict) and camera.get("id") == camera_id
            for camera in cameras
        )
    except Exception:
        return False


def _sync_backend_camera_enabled(camera_id: str, enabled: bool) -> bool:
    """Grava cameras.enabled no backend (o painel de fluxo esconde as desligadas)."""
    import requests
    base = backend_base_url()
    try:
        cameras = requests.get(f"{base}/api/cameras", timeout=3).json()
        current = next((c for c in cameras if c.get("id") == camera_id), None)
        if current is None:
            return False
        body = {
            "id": camera_id,
            "name": current.get("name") or camera_id,
            "location": current.get("location") or "",
            "rtspUrl": current.get("rtspUrl") or "",
            "enabled": bool(enabled),
        }
        return requests.post(f"{base}/api/cameras", json=body, timeout=3).status_code < 300
    except Exception:
        return False


def _save_camera_options(camera_id: str, options: Dict[str, bool]) -> None:
    path = _geometry_store_path()
    data = {}
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            data = {}
    entry = data.get(camera_id) or dict(DEFAULT_CAMERA_GEOMETRIES.get(camera_id, {}))
    if "entry_line" not in entry:
        entry["entry_line"] = [[DEFAULT_ENTRY[0][0], 0.78], [DEFAULT_ENTRY[1][0], 0.78]]
        entry["confirmation_line"] = [[DEFAULT_CONFIRM[0][0], 0.71], [DEFAULT_CONFIRM[1][0], 0.71]]
    entry.update(options)
    data[camera_id] = entry
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")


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


def _line_config_for(camera_id: str, entry_line, confirmation_line) -> LineConfig:
    """Configuração da linha: a do backend (fonte oficial) ou, se ele estiver
    fora do ar, a geometria local salva em portal_geometries.json."""
    options = _camera_options(camera_id)
    local = LineConfig(entry_line=entry_line, confirmation_line=confirmation_line, enabled=options["counting"])
    remote = line_sync.fetch_line_config(camera_id)
    if remote:
        try:
            return LineConfig.from_dict(remote, fallback=local)
        except ValueError:
            pass
    else:
        # Primeira vez desta câmera: registra a configuração local no backend.
        line_sync.push_line_config(camera_id, local.to_dict(), event_id=None)
    return local


def _make_worker(cam_id: str, source: str, entry_line, confirmation_line, **extra) -> PortalWorker:
    options = _camera_options(cam_id)
    return PortalWorker(
        camera_id=cam_id,
        source=source,
        backend_url=os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events"),
        model=extra.pop("model", "yolo11n-seg.pt"),
        confidence=extra.pop("confidence", 0.20),
        global_tracker=global_tracker,
        overlay=options["overlay"],
        analysis=options["analysis"],
        line_config=_line_config_for(cam_id, entry_line, confirmation_line),
        outbox=outbox,
        face_processor=face_processor,
        **extra,
    )


def _reload_authorized_gallery() -> Dict[str, object]:
    import numpy as np
    import requests

    try:
        resp = requests.get(f"{backend_base_url()}/api/biometrics/gallery", headers=_ai_headers(), timeout=2.5)
        resp.raise_for_status()
        data = resp.json()
        policy_raw = data.get("policy") or {}
        face_processor.set_policy(
            ValidationPolicy(
                confirm_threshold=float(policy_raw.get("calibratedConfirmThreshold", 0.42)),
                probable_threshold=float(policy_raw.get("calibratedProbableThreshold", 0.32)),
                ambiguity_margin=float(policy_raw.get("calibratedMargin", 0.05)),
                min_confirm_frames=int(policy_raw.get("minConfirmFrames", 3)),
                require_legal_basis=bool(policy_raw.get("requireLegalBasis", True)),
                allow_auto_nominal_id=bool(policy_raw.get("allowAutoNominalId", False)),
            )
        )
        entries = []
        for item in data.get("gallery") or []:
            vecs = [np.asarray(v["embedding"], dtype=np.float32) for v in item.get("embeddings") or [] if v.get("embedding")]
            if not vecs:
                continue
            entries.append(
                AuthorizedIdentity(
                    person_id=str(item["personId"]),
                    tracking_global_id=item.get("trackingGlobalId"),
                    display_code=str(item.get("displayCode") or item["personId"]),
                    full_name=item.get("fullName"),
                    legal_basis=str(item.get("legalBasis") or "NONE"),
                    authorized=True,
                    embeddings=vecs,
                )
            )
        loaded = face_processor.update_authorized_gallery(entries)
        return {"loaded": loaded, "ok": True}
    except Exception as exc:
        return {"loaded": 0, "ok": False, "error": str(exc)}


@app.on_event("startup")
def start_outbox():
    outbox.start(interval=float(os.getenv("UEFLUX_OUTBOX_INTERVAL", "1.0")))
    face_processor.start()
    _reload_authorized_gallery()


@app.on_event("shutdown")
def stop_outbox():
    face_processor.stop()
    outbox.stop()


@app.on_event("startup")
def auto_start_configured_portals():
    saved_geoms = _load_saved_geometries()
    for cam_id, source in _portal_sources().items():
        geom = saved_geoms.get(cam_id, {})
        if not source or cam_id in portal_workers or not _camera_enabled(cam_id):
            continue
        entry_line = geom.get("entry_line") or [[DEFAULT_ENTRY[0][0], 0.78], [DEFAULT_ENTRY[1][0], 0.78]]
        confirmation_line = geom.get("confirmation_line") or [[DEFAULT_CONFIRM[0][0], 0.71], [DEFAULT_CONFIRM[1][0], 0.71]]
        worker = _make_worker(cam_id, source, entry_line, confirmation_line)
        portal_workers[cam_id] = worker
        worker.start()



# ------------------------------------------------------------------
# Descoberta automatica: cameras listadas em cameras_auto.json entram
# sozinhas quando aparecem na rede (sem editar .env nem reiniciar).
# ------------------------------------------------------------------
from app.vision.camera_discovery import CameraDiscovery  # noqa: E402

camera_discovery: Optional[CameraDiscovery] = None


def _start_discovered_camera(cam: dict, source: str) -> None:
    cam_id = cam["id"]
    if not _camera_enabled(cam_id):
        return  # desligada pelo operador: a descoberta não religa
    geom = _load_saved_geometries().get(cam_id, {})
    entry_line = geom.get("entry_line") or [[DEFAULT_ENTRY[0][0], 0.78], [DEFAULT_ENTRY[1][0], 0.78]]
    confirmation_line = geom.get("confirmation_line") or [[DEFAULT_CONFIRM[0][0], 0.71], [DEFAULT_CONFIRM[1][0], 0.71]]
    _save_camera_geometry(cam_id, entry_line, confirmation_line, source=source)
    old = portal_workers.get(cam_id)
    if old:
        old.stop()
    # Mantem o cadastro do painel em dia (sem gravar a senha no banco).
    # Vem antes do worker: a linha de contagem no backend exige a câmera cadastrada.
    try:
        import urllib.request
        backend = os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events").rsplit("/api/", 1)[0]
        payload = json.dumps({
            "id": cam_id,
            "name": cam.get("name") or cam_id,
            "location": cam.get("location") or f"VLAN CPDS - {cam['ip']}",
            "rtspUrl": "",
            "enabled": True,
        }).encode()
        req = urllib.request.Request(f"{backend}/api/cameras", data=payload, headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=5).close()
    except Exception:
        pass
    worker = _make_worker(cam_id, source, entry_line, confirmation_line)
    portal_workers[cam_id] = worker
    worker.start()


def _worker_state(cam_id: str) -> Optional[str]:
    if not _camera_enabled(cam_id):
        return "disabled"
    worker = portal_workers.get(cam_id)
    if not worker or not worker.is_running:
        return None
    return worker.status


@app.on_event("startup")
def start_camera_discovery():
    global camera_discovery
    if os.getenv("UEFLUX_CAMERA_DISCOVERY", "1") in ("0", "false", "no"):
        return
    camera_discovery = CameraDiscovery(
        current_source=lambda cam_id: _portal_sources().get(cam_id, ""),
        worker_state=_worker_state,
        on_found=_start_discovered_camera,
        interval=float(os.getenv("UEFLUX_DISCOVERY_INTERVAL", "20")),
    )
    camera_discovery.start()


# ------------------------------------------------------------------
# Vigia: câmera cujo processamento PAROU por erro (não queda de rede, que o
# próprio worker já reconecta) volta sozinha, com espera crescente
# (10 s, 20 s, 40 s ... até 10 min) para não entrar em laço se o erro persistir.
# ------------------------------------------------------------------
import logging  # noqa: E402
import threading  # noqa: E402

watchdog_log = logging.getLogger("ueflux.watchdog")
_watchdog_state: Dict[str, Dict[str, float]] = {}
_watchdog_stop = threading.Event()
WATCHDOG_FIRST_DELAY = 10.0
WATCHDOG_MAX_DELAY = 600.0


def _watchdog_tick(now: Optional[float] = None) -> None:
    now = time.monotonic() if now is None else now
    for cam_id, worker in list(portal_workers.items()):
        state = _watchdog_state.get(cam_id)
        if worker.is_running or worker.status != "error" or not _camera_enabled(cam_id):
            # Funcionando há 10 min desde o último religamento: zera a espera.
            if state and worker.status == "processing" and now - state["restarted_at"] > WATCHDOG_MAX_DELAY:
                _watchdog_state.pop(cam_id, None)
            continue
        if state is None:
            state = _watchdog_state[cam_id] = {
                "delay": WATCHDOG_FIRST_DELAY, "next_at": now + WATCHDOG_FIRST_DELAY,
                "restarted_at": 0.0, "restarts": 0.0,
            }
        if now < state["next_at"]:
            continue
        watchdog_log.warning("camera %s parou com erro (%s); religando (tentativa %d)",
                             cam_id, worker.error, int(state["restarts"]) + 1)
        try:
            portal_start(PortalRequest(camera_id=cam_id))
        except Exception:
            watchdog_log.exception("falha ao religar camera %s", cam_id)
        state["restarts"] += 1
        state["restarted_at"] = now
        state["delay"] = min(WATCHDOG_MAX_DELAY, state["delay"] * 2)
        state["next_at"] = now + state["delay"]


def _watchdog_loop() -> None:
    while not _watchdog_stop.wait(5.0):
        try:
            _watchdog_tick()
        except Exception:
            watchdog_log.exception("falha no vigia de cameras")


@app.on_event("startup")
def start_camera_watchdog():
    if os.getenv("UEFLUX_CAMERA_WATCHDOG", "1") in ("0", "false", "no"):
        return
    threading.Thread(target=_watchdog_loop, daemon=True, name="camera-watchdog").start()


@app.on_event("shutdown")
def stop_camera_watchdog():
    _watchdog_stop.set()


@app.get("/portal/watchdog")
def camera_watchdog_status():
    now = time.monotonic()
    return {
        cam_id: {"restarts": int(s["restarts"]), "next_retry_in_s": max(0, round(s["next_at"] - now))}
        for cam_id, s in _watchdog_state.items()
    }


@app.get("/portal/discovery")
def camera_discovery_status():
    if not camera_discovery:
        return {"enabled": False, "cameras": {}}
    return {"enabled": True, "cameras": camera_discovery.status}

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


@app.get("/presence")
def presence_total():
    """Pessoas no evento agora: soma dos presentes confirmados em cada câmera
    (UEFLUX_PRESENCE_CAMERAS). Câmeras sem vídeo ou sem varredura recente ficam
    fora do total; UEFLUX_PRESENCE_TOTAL_EXCLUDE tira câmeras que olham a mesma área."""
    return summarize_presence([worker.metrics() for worker in list(portal_workers.values())],
                              excluded=presence_total_excluded())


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
    face_processor.clear_all()
    _last_ai_sync_state.clear()
    for worker in portal_workers.values():
        with worker.geometry_lock:
            worker.global_ids.clear()
            worker.recent_tracks.clear()
            worker.person_snapshots.clear()
            worker.last_encoded.clear()
            worker.pending_passages.clear()
            worker.entries = 0
            worker.exits = 0
            worker.passages_unlinked = 0
    return {"message": "Sessão de rastreamento reiniciada com sucesso."}


class EventChangedRequest(BaseModel):
    eventId: Optional[str] = None


@app.post("/monitoring/event-changed")
def monitoring_event_changed(req: EventChangedRequest):
    """Chamado pelo backend ao iniciar/encerrar um evento: zera a sessão de
    rastreamento (IDs e contadores do vídeo) e recarrega a linha efetiva de
    cada câmera (a do evento novo, ou a padrão)."""
    reset_tracking()
    reloaded = {}
    for cam_id, worker in list(portal_workers.items()):
        remote = line_sync.fetch_line_config(cam_id)
        if remote:
            try:
                worker.apply_line_config(remote)
                reloaded[cam_id] = remote.get("line_id")
            except ValueError as exc:
                reloaded[cam_id] = f"inválida: {exc}"
    return {"eventId": req.eventId, "reloaded": reloaded}


@app.get("/monitoring/outbox")
def monitoring_outbox(dead: bool = False):
    data = outbox.stats()
    if dead:
        data["dead_items"] = outbox.dead_items()
    return data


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
    face_processor.remove_track(global_id)
    for worker in portal_workers.values():
        with worker.geometry_lock:
            to_del = [tid for tid, gid in worker.global_ids.items() if gid == global_id]
            for tid in to_del:
                del worker.global_ids[tid]
            worker.person_snapshots.pop(global_id, None)
    return {'status': 'removed', 'global_id': global_id, 'success': removed}


@app.get('/face/metrics')
def face_metrics():
    cameras = {}
    for cid, worker in portal_workers.items():
        m = worker.metrics()
        cameras[cid] = {
            "fps": m.get("fps", 0),
            "processingMs": m.get("processing_ms", 0),
            "skippedFrames": m.get("skipped_frames", 0),
            "peopleVisible": m.get("people_visible", 0),
            "status": m.get("status"),
        }
    return {
        "faceWorker": face_processor.get_metrics(),
        "cameras": cameras,
    }


@app.post('/face/reload-gallery')
def face_reload_gallery():
    return _reload_authorized_gallery()


@app.post('/face/extract-embedding')
async def face_extract_embedding(file: UploadFile = File(...)):
    import cv2
    import numpy as np

    raw = await file.read()
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(400, "Imagem inválida.")
    dets = face_processor.engine.detect(img, score_threshold=0.50)
    if not dets:
        return {"accepted": False, "quality": {"rejection_reasons": ["no_face_detected"]}}
    best = dets[0]
    q = assess_face_quality(img, best.box, best.score, best.landmarks)
    if not q.accepted:
        return {"accepted": False, "quality": {**q.to_payload(), "rejection_reasons": q.rejection_reasons}}
    emb = face_processor.engine.extract_embedding(img, best)
    if emb is None:
        return {"accepted": False, "quality": {"rejection_reasons": ["embedding_extraction_failed"]}}
    return {
        "accepted": True,
        "quality": {**q.to_payload(), "quality_score": q.quality_score, "rejection_reasons": []},
        "embedding": [round(float(x), 6) for x in emb.tolist()],
        "model": face_processor.engine.recognizer_model,
    }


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
    if not _camera_enabled(req.camera_id):
        raise HTTPException(409, "Câmera desligada. Ligue-a na Visão das câmeras.")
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
    worker = _make_worker(
        req.camera_id, source, resolved_entry, resolved_confirm,
        model=req.model_name, confidence=req.confidence,
        roi=req.roi, entry_y=req.entry_y, confirm_y=req.confirm_y,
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
    synced = line_sync.push_line_config(camera_id, worker.line.to_dict(), event_id=worker.line.event_id)
    if synced and synced.get("line_id"):
        worker.apply_line_config(synced)
    return {"geometry": updated_geom, "saved_in_backend": bool(synced),
            "entries": worker.entries, "message": "Geometria aplicada sem reiniciar a câmera"}


class LineConfigRequest(BaseModel):
    enabled: bool = True
    mode: str = "BIDIRECTIONAL"
    invert_direction: bool = False
    entry_line: Optional[List[List[float]]] = None
    confirmation_line: Optional[List[List[float]]] = None
    line_id: Optional[str] = None
    event_id: Optional[str] = None
    portal_name: Optional[str] = None
    version: int = 0


@app.put("/portal/{camera_id}/line-config")
def update_line_config(camera_id: str, req: LineConfigRequest):
    """Chamado pelo backend quando a linha de contagem muda no banco."""
    data = req.model_dump()
    worker = portal_workers.get(camera_id)
    if data.get("entry_line") and data.get("confirmation_line"):
        _save_camera_geometry(camera_id, data["entry_line"], data["confirmation_line"])
    options = _camera_options(camera_id)
    options["counting"] = bool(req.enabled)
    _save_camera_options(camera_id, options)
    if not worker:
        return {"camera_id": camera_id, "applied": False, "reason": "câmera não iniciada; vale no próximo início"}
    try:
        line = worker.apply_line_config(data)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"camera_id": camera_id, "applied": True, "line": line}


class CameraOptionsRequest(BaseModel):
    counting: Optional[bool] = None
    overlay: Optional[bool] = None
    analysis: Optional[bool] = None


@app.get("/portal/options")
def portal_options_all():
    saved = _load_saved_geometries()
    return {cam_id: _camera_options(cam_id) for cam_id in saved}


class CameraPowerRequest(BaseModel):
    enabled: bool


@app.post("/portal/{camera_id}/power")
def portal_power(camera_id: str, req: CameraPowerRequest):
    """Liga/desliga a câmera. Desligada: para vídeo e IA, não volta sozinha
    (nem no reinício nem pela descoberta) e some do painel de fluxo."""
    if camera_id not in _portal_sources() and not _backend_camera_exists(camera_id):
        raise HTTPException(404, "Câmera não encontrada")
    options = _camera_options(camera_id)
    options["enabled"] = bool(req.enabled)
    _save_camera_options(camera_id, options)
    worker = portal_workers.get(camera_id)
    if not req.enabled:
        if worker:
            worker.stop()
            portal_workers.pop(camera_id, None)
        if global_tracker is not None:
            global_tracker.set_visible(camera_id, [])
    elif not (worker and worker.is_running):
        try:
            portal_start(PortalRequest(camera_id=camera_id))
        except HTTPException:
            pass  # sem fonte configurada: fica ligada e a descoberta inicia quando achar
    synced = _sync_backend_camera_enabled(camera_id, req.enabled)
    return {"camera_id": camera_id, **options, "saved_in_backend": synced}


@app.post("/portal/{camera_id}/options")
def portal_options_update(camera_id: str, req: CameraOptionsRequest):
    options = _camera_options(camera_id)
    if req.counting is not None:
        options["counting"] = req.counting
    if req.overlay is not None:
        options["overlay"] = req.overlay
    if req.analysis is not None:
        options["analysis"] = req.analysis
    _save_camera_options(camera_id, options)
    worker = portal_workers.get(camera_id)
    synced = None
    if worker:
        worker.update_options(**_worker_options(options))
        if req.counting is not None:
            # Ativar/desativar a linha é configuração persistente do backend.
            synced = line_sync.push_line_config(camera_id, worker.line.to_dict(), event_id=worker.line.event_id)
    return {"camera_id": camera_id, **options, "saved_in_backend": bool(synced) if req.counting is not None else None}


@app.get("/portal/{camera_id}/status")
def portal_status(camera_id: str):
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    return worker.metrics()


_PLACEHOLDERS: Dict[str, bytes] = {}


def _encoded_variant(worker, width: int, quality: int):
    """Quadro atual na largura/qualidade pedidas; cacheado por quadro para
    que varios espectadores da mesma variante nao recodifiquem."""
    if width <= 0 and quality >= 95:
        return worker.snapshot(quality)
    with worker.lock:
        # Antes do primeiro quadro o atributo ainda pode não existir.
        img = getattr(worker, "frame_image", None)
        index = getattr(worker, "frame_index", 0)
    if img is None:
        return None, index
    cache = worker.__dict__.setdefault("_stream_variants", {})
    key = (width, quality)
    hit = cache.get(key)
    if hit and hit[0] == index:
        return hit[1], index
    import cv2
    h, w = img.shape[:2]
    if width and w > width:
        img = cv2.resize(img, (width, round(h * width / w)), interpolation=cv2.INTER_AREA)
    ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        return None, index
    data = jpg.tobytes()
    cache[key] = (index, data)
    return data, index


def _placeholder_jpeg(status: str) -> bytes:
    cached = _PLACEHOLDERS.get(status)
    if cached:
        return cached
    import cv2
    import numpy as np
    img = np.full((360, 640, 3), (27, 17, 8), dtype=np.uint8)
    label = {"connecting": "CONECTANDO...", "reconnecting": "RECONECTANDO..."}.get(status, "SEM SINAL")
    font = cv2.FONT_HERSHEY_SIMPLEX
    (tw, _), _ = cv2.getTextSize(label, font, 1.0, 2)
    cv2.putText(img, label, ((640 - tw) // 2, 175), font, 1.0, (130, 145, 164), 2, cv2.LINE_AA)
    sub_label = "Aguardando a camera responder"
    (sw, _), _ = cv2.getTextSize(sub_label, font, 0.5, 1)
    cv2.putText(img, sub_label, ((640 - sw) // 2, 210), font, 0.5, (100, 112, 128), 1, cv2.LINE_AA)
    ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 80])
    data = jpg.tobytes() if ok else b""
    _PLACEHOLDERS[status] = data
    return data


@app.get("/portal/{camera_id}/stream")
def portal_stream(
    camera_id: str,
    quality: int = Query(default=95, ge=50, le=100),
    width: int = Query(default=0, ge=0, le=3840),
    fps: float = Query(default=0, ge=0, le=60),
):
    """MJPEG ao vivo. width>0 reduz a largura (miniaturas), fps>0 limita a taxa;
    sem parametros entrega a resolucao original da camera."""
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não iniciada")
    min_interval = 1.0 / fps if fps else 0.0

    def frames():
        # Sem sinal: manda uma imagem "SEM SINAL" na hora e a cada 2 s.
        # Assim o proxy/Cloudflare recebe bytes (sem 524) e a conexao
        # fechada pelo navegador e detectada (sem threads presas).
        last_index = -1
        last_sent = 0.0
        while worker.is_running:
            live = worker.status == "processing"
            if live and min_interval and time.monotonic() - last_sent < min_interval:
                time.sleep(min(.02, min_interval / 2))
                continue
            frame, index = _encoded_variant(worker, width, quality)
            if live and frame is not None and index != last_index:
                last_index = index
                last_sent = time.monotonic()
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + frame + b"\r\n"
            elif not live and time.monotonic() - last_sent > 2.0:
                last_sent = time.monotonic()
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + _placeholder_jpeg(worker.status) + b"\r\n"
            else:
                time.sleep(.015)
    return StreamingResponse(frames(), media_type="multipart/x-mixed-replace; boundary=frame",
                             headers={"Cache-Control": "no-store"})


@app.get("/portal/{camera_id}/frame.jpg")
def portal_frame(
    camera_id: str,
    quality: int = Query(default=70, ge=50, le=95),
    width: int = Query(default=960, ge=0, le=3840),
):
    """Um quadro JPEG (o mais recente). O painel pede quadros em sequência em vez
    de manter um MJPEG aberto: cada câmera em MJPEG prende uma conexão HTTP para
    sempre e o navegador só abre 6 por endereço, então o mosaico esgotava as
    conexões e o vídeo ampliado/portal ficava preto esperando na fila."""
    from fastapi import Response
    worker = portal_workers.get(camera_id)
    if not worker or not worker.is_running:
        raise HTTPException(404, "Câmera não iniciada")
    headers = {"Cache-Control": "no-store", "X-Frame-Index": "0",
               "X-Camera-Status": str(worker.status or "")}
    data, index = _encoded_variant(worker, width, quality) if worker.status == "processing" else (None, 0)
    if not data:
        headers["X-Camera-Status"] = worker.status or "connecting"
        return Response(_placeholder_jpeg(worker.status or "connecting"), media_type="image/jpeg",
                        status_code=503, headers=headers)
    headers["X-Frame-Index"] = str(index)
    return Response(data, media_type="image/jpeg", headers=headers)


@app.post("/portal/{camera_id}/stop")
def portal_stop(camera_id: str):
    worker = portal_workers.get(camera_id)
    if not worker:
        raise HTTPException(404, "Câmera não encontrada")
    worker.stop()
    return worker.metrics()


# ------------------------------------------------------------------
# Zonas de calor: permanência (pessoa-segundos) por célula da imagem de cada câmera.
# ------------------------------------------------------------------
from app.vision.heatmap import HEATMAP  # noqa: E402


@app.get("/heatmap")
def heatmap(window: int = Query(default=60, ge=1, le=1440)):
    """Grade de permanência por câmera nos últimos `window` minutos."""
    return HEATMAP.query(window)


@app.post("/heatmap/reset")
def heatmap_reset(camera_id: Optional[str] = None):
    HEATMAP.reset(camera_id)
    return {"reset": camera_id or "all"}


@app.on_event("shutdown")
def heatmap_save_on_shutdown():
    HEATMAP.save()
