"""Teste de fumaça do PortalWorker com vídeo real (somente leitura).

Abre a câmera indicada por alguns segundos com o código desta branch, sem
backend (as passagens ficam numa fila temporária) e sem gravar fotos na pasta
de produção. Verifica que o loop roda: detecção, rastreamento, linha
ativada/desativada e relato de estado. Não valida a contagem (ver testes de regras).

Uso: SMOKE_CAMERA=cam-extra-4934 SMOKE_SECONDS=25 python tests/smoke_worker_live.py
"""
import json
import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.services.outbox import Outbox  # noqa: E402
from app.vision.global_tracking import GlobalTracker  # noqa: E402
from app.vision.passage_rules import LineConfig  # noqa: E402
from app.vision.portal_worker import PortalWorker  # noqa: E402

camera = os.environ.get("SMOKE_CAMERA", "cam-extra-4934")
seconds = float(os.environ.get("SMOKE_SECONDS", "25"))
geometries = json.loads(Path(os.environ["SMOKE_GEOMETRIES"]).read_text(encoding="utf-8"))
source = geometries[camera]["source"]
geom = geometries[camera]

with tempfile.TemporaryDirectory() as tmp:
    outbox = Outbox(Path(tmp) / "outbox.sqlite3", base_url="http://127.0.0.1:4199")
    line = LineConfig(entry_line=geom["entry_line"], confirmation_line=geom["confirmation_line"], line_id="smoke")
    worker = PortalWorker(camera_id=camera, source=source, backend_url="http://127.0.0.1:4199/api/events",
                          model=os.environ.get("UEFLUX_PERSON_MODEL", "yolo11n-seg.pt"), confidence=0.2,
                          global_tracker=GlobalTracker(), line_config=line, outbox=outbox)
    worker.start()
    half = seconds / 2
    time.sleep(half)
    first = worker.metrics()
    worker.update_options(counting=False)  # linha desativada: rastreamento deve continuar
    time.sleep(half)
    second = worker.metrics()
    worker.stop()
    time.sleep(1)
    queue = outbox.stats()
    keys = ("status", "error", "fps", "processed_frames", "people_visible", "entries", "exits",
            "counting", "analysis", "processing_resolution", "inference_provider")
    print("METADE 1 (linha ativa):     ", {k: first.get(k) for k in keys})
    print("METADE 2 (linha desativada):", {k: second.get(k) for k in keys})
    print("FILA:", {k: queue[k] for k in ("pending", "dead")})
    ok = (first["status"] == "processing" and second["processed_frames"] > first["processed_frames"] > 0
          and second["counting"] is False and second["status"] == "processing")
    passages_after_disable = second["entries"] + second["exits"] - first["entries"] - first["exits"]
    print("passagens com linha desativada:", passages_after_disable)
    print("RESULTADO:", "OK" if ok and passages_after_disable == 0 else "FALHA")
    sys.exit(0 if ok and passages_after_disable == 0 else 1)
