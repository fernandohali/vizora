"""Leitura e gravação da linha de contagem no backend (fonte oficial da configuração).

Falhas de rede não interrompem a câmera: quem chama cai na configuração local.
"""
from typing import Optional
from urllib.parse import quote

import requests

from app.services.outbox import backend_base_url

TIMEOUT = 3


def _to_ai(line: dict) -> dict:
    """Converte a resposta do backend (camelCase) para o formato da IA."""
    return {
        "line_id": line.get("id") or line.get("line_id"),
        "event_id": line.get("eventId", line.get("event_id")),
        "portal_name": line.get("portalName", line.get("portal_name")),
        "enabled": line.get("enabled", True),
        "mode": line.get("mode", "BIDIRECTIONAL"),
        "invert_direction": line.get("invertDirection", line.get("invert_direction", False)),
        "entry_line": line.get("entryLine", line.get("entry_line")),
        "confirmation_line": line.get("confirmationLine", line.get("confirmation_line")),
        "version": line.get("version", 0),
    }


def fetch_line_config(camera_id: str, base_url: Optional[str] = None) -> Optional[dict]:
    """Linha efetiva da câmera (do evento ativo ou a padrão). None se não houver/indisponível."""
    url = f"{(base_url or backend_base_url())}/api/counting-lines/resolve/{quote(camera_id, safe='')}?format=ai"
    try:
        response = requests.get(url, timeout=TIMEOUT)
        if response.status_code != 200:
            return None
        return _to_ai(response.json())
    except Exception:
        return None


def push_line_config(camera_id: str, line: dict, event_id: Optional[str] = None,
                     base_url: Optional[str] = None) -> Optional[dict]:
    """Grava a configuração no backend. Retorna a linha salva (formato da IA) ou None."""
    body = {
        "eventId": event_id,
        "enabled": bool(line.get("enabled", True)),
        "mode": line.get("mode", "BIDIRECTIONAL"),
        "invertDirection": bool(line.get("invert_direction", False)),
        "entryLine": line.get("entry_line"),
        "confirmationLine": line.get("confirmation_line"),
        "updatedBy": "ai-service",
    }
    if line.get("portal_name") is not None:
        body["portalName"] = line["portal_name"]
    url = f"{(base_url or backend_base_url())}/api/counting-lines/{quote(camera_id, safe='')}"
    try:
        response = requests.put(url, json=body, timeout=TIMEOUT)
        if response.status_code != 200:
            return None
        return _to_ai(response.json())
    except Exception:
        return None
