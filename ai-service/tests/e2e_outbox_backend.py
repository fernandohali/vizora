"""Integração IA -> backend real (banco de TESTE) — DADOS SIMULADOS.

Não roda no `unittest discover` (nome não começa com test_). Uso:
    BACKEND_BASE_URL=http://127.0.0.1:4100 python tests/e2e_outbox_backend.py

Cobre: fila com backend fora do ar, reinício da IA com fila pendente,
reenvio sem duplicar, gravação/leitura da linha de contagem e estado da câmera.
"""
import os
import sys
import tempfile
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.services.outbox import Outbox  # noqa: E402
from app.services import line_sync  # noqa: E402

BASE = os.environ["BACKEND_BASE_URL"].rstrip("/")
DEAD = "http://127.0.0.1:4199"  # porta sem nada: simula backend fora do ar
CAM = "cam-e2e"


def check(label, condition):
    print(("OK   " if condition else "FALHA") + " " + label)
    if not condition:
        raise SystemExit(1)


requests.post(f"{BASE}/api/cameras", json={"id": CAM, "name": "Câmera E2E", "location": "teste", "rtspUrl": ""}, timeout=5)
event = requests.post(f"{BASE}/api/monitored-events", json={
    "name": "E2E", "startsAt": "2026-01-01T00:00:00Z", "endsAt": "2027-01-01T00:00:00Z"}, timeout=5).json()
started = requests.post(f"{BASE}/api/monitored-events/{event['id']}/start", timeout=5)
check("evento de teste iniciado", started.status_code == 200)

line = line_sync.push_line_config(CAM, {
    "entry_line": [[.408, .78], [.569, .78]], "confirmation_line": [[.43, .70], [.54, .70]],
    "enabled": True, "mode": "BIDIRECTIONAL", "invert_direction": False, "portal_name": "Portão E2E",
}, base_url=BASE)
check("linha gravada no backend pela IA", bool(line and line["line_id"]))
fetched = line_sync.fetch_line_config(CAM, base_url=BASE)
check("linha relida pela IA (formato da IA)", fetched["line_id"] == line["line_id"] and fetched["portal_name"] == "Portão E2E")

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / "outbox.sqlite3"
    offline = Outbox(path, base_url=DEAD, max_backoff=0)
    uids = [offline.enqueue_passage(camera_id=CAM, event_type=t, tracker_id=i, counting_line_id=line["line_id"])
            for i, t in enumerate(["ENTRY", "ENTRY", "EXIT"])]
    offline.enqueue_camera_status(CAM, "reconnecting", "Câmera fora da rede")
    offline.flush_once()
    check("backend fora do ar: 4 itens continuam na fila", offline.stats()["pending"] == 4)
    del offline  # "reinício" da IA

    online = Outbox(path, base_url=BASE, max_backoff=0)
    online.flush_once()
    check("após reinício: fila entregue", online.stats()["pending"] == 0)

    # Reenvio forçado dos mesmos UIDs (resposta perdida): não pode duplicar.
    again = Outbox(Path(tmp) / "again.sqlite3", base_url=BASE, max_backoff=0)
    for uid in uids:
        again.enqueue("passage", {"passageUid": uid, "cameraId": CAM, "eventType": "ENTRY"}, uid=uid)
    again.flush_once()
    check("reenvio dos mesmos UIDs aceito como duplicata", again.stats()["pending"] == 0)

passages = requests.get(f"{BASE}/api/monitored-events/{event['id']}/passages", timeout=5).json()
check("3 passagens no evento, sem duplicatas", len(passages) == 3)
check("passagens vinculadas à linha", all(p["countingLineId"] == line["line_id"] for p in passages))
stats = requests.get(f"{BASE}/api/stats/realtime", timeout=5).json()
check("indicadores do evento: 2 entradas, 1 saída", stats["totalEntries"] == 2 and stats["totalExits"] == 1)
log = requests.get(f"{BASE}/api/cameras/{CAM}/status-log", timeout=5).json()
check("perda de sinal registrada", any(item["status"] == "reconnecting" for item in log))
requests.post(f"{BASE}/api/monitored-events/{event['id']}/close", timeout=5)
print("E2E concluído (dados simulados)")
