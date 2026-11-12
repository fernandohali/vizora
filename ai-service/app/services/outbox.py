"""Fila persistente (SQLite) para entregar passagens e estados de câmera ao backend.

Cada passagem recebe um passageUid na hora do cruzamento e é gravada em disco
antes de qualquer envio. Um thread envia em lote para /api/events/batch e só
apaga o item quando o backend confirma ("created" ou "duplicate"). Assim:
- o backend fora do ar não perde passagens (são reenviadas depois);
- reenvios após queda/reinício não duplicam (o backend é idempotente pelo UID);
- o processamento de vídeo nunca espera a rede.
"""
import json
import os
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

import requests

SCHEMA = """
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    uid TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    created_at REAL NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at REAL NOT NULL DEFAULT 0,
    last_error TEXT,
    dead INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(dead, next_attempt_at);
"""


def new_passage_uid() -> str:
    return uuid.uuid4().hex


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def default_outbox_path() -> Path:
    custom = os.getenv("UEFLUX_OUTBOX_PATH", "").strip()
    if custom:
        return Path(custom)
    return Path(os.getenv("UEFLUX_STATE_DIR", "/app/data/state")) / "outbox.sqlite3"


def backend_base_url() -> str:
    explicit = os.getenv("BACKEND_BASE_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    events_url = os.getenv("NODE_BACKEND_URL", "http://localhost:4000/api/events")
    return events_url.split("/api/", 1)[0].rstrip("/")


class Outbox:
    def __init__(self, path: Path, base_url: Optional[str] = None, batch_size: int = 100,
                 max_backoff: float = 60.0, post: Optional[Callable] = None):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.base_url = (base_url or backend_base_url()).rstrip("/")
        self.batch_size = batch_size
        self.max_backoff = max_backoff
        self._post = post or (lambda url, body: requests.post(url, json=body, timeout=5))
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = None
        self.last_error = None
        self.last_success_at = None
        self.delivered = 0
        with self._connect() as db:
            db.executescript(SCHEMA)

    def _connect(self):
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        return db

    # ------------------------------------------------------------------ fila
    def enqueue(self, kind: str, payload: dict, uid: Optional[str] = None) -> str:
        uid = uid or payload.get("passageUid") or uuid.uuid4().hex
        with self._lock, self._connect() as db:
            db.execute(
                "INSERT OR IGNORE INTO outbox(kind, uid, payload, created_at) VALUES (?,?,?,?)",
                (kind, uid, json.dumps(payload), time.time()),
            )
        self._wake.set()
        return uid

    def enqueue_passage(self, *, camera_id: str, event_type: str, tracker_id: int,
                        global_id: Optional[str] = None, counting_line_id: Optional[str] = None,
                        confidence: Optional[float] = None, snapshot_path: Optional[str] = None,
                        timestamp: Optional[str] = None) -> str:
        payload = {
            "passageUid": new_passage_uid(),
            "cameraId": camera_id,
            "eventType": event_type,
            "trackerId": int(tracker_id),
            "timestamp": timestamp or utc_now_iso(),
        }
        if global_id:
            payload["globalId"] = global_id
        if counting_line_id:
            payload["countingLineId"] = counting_line_id
        if confidence is not None:
            payload["confidence"] = float(confidence)
        if snapshot_path:
            payload["snapshotPath"] = snapshot_path
        return self.enqueue("passage", payload, uid=payload["passageUid"])

    def enqueue_camera_status(self, camera_id: str, status: str, error: Optional[str] = None) -> str:
        payload = {"cameraId": camera_id, "status": status, "error": error, "at": utc_now_iso()}
        return self.enqueue("camera_status", payload)

    def stats(self) -> dict:
        with self._connect() as db:
            pending = db.execute("SELECT COUNT(*) FROM outbox WHERE dead=0").fetchone()[0]
            dead = db.execute("SELECT COUNT(*) FROM outbox WHERE dead=1").fetchone()[0]
            oldest = db.execute("SELECT MIN(created_at) FROM outbox WHERE dead=0").fetchone()[0]
        return {
            "pending": pending, "dead": dead, "delivered": self.delivered,
            "oldest_pending_seconds": round(time.time() - oldest, 1) if oldest else 0,
            "last_error": self.last_error, "last_success_at": self.last_success_at,
            "path": str(self.path),
        }

    def dead_items(self, limit: int = 50):
        with self._connect() as db:
            rows = db.execute("SELECT kind, uid, payload, attempts, last_error FROM outbox WHERE dead=1 ORDER BY id DESC LIMIT ?",
                              (limit,)).fetchall()
        return [{"kind": k, "uid": u, "payload": json.loads(p), "attempts": a, "error": e} for k, u, p, a, e in rows]

    # ---------------------------------------------------------------- entrega
    def _due(self, kind: str, limit: int):
        with self._connect() as db:
            return db.execute(
                "SELECT id, uid, payload, attempts FROM outbox WHERE dead=0 AND kind=? AND next_attempt_at<=? ORDER BY id LIMIT ?",
                (kind, time.time(), limit),
            ).fetchall()

    def _delete(self, ids):
        if ids:
            with self._lock, self._connect() as db:
                db.executemany("DELETE FROM outbox WHERE id=?", [(i,) for i in ids])
            self.delivered += len(ids)
            self.last_success_at = utc_now_iso()

    def _retry(self, rows, error: str):
        with self._lock, self._connect() as db:
            for row_id, _uid, _payload, attempts in rows:
                delay = min(self.max_backoff, 2 ** min(attempts, 6))
                db.execute("UPDATE outbox SET attempts=attempts+1, next_attempt_at=?, last_error=? WHERE id=?",
                           (time.time() + delay, error[:500], row_id))
        self.last_error = error[:500]

    def _kill(self, row_id: int, error: str):
        with self._lock, self._connect() as db:
            db.execute("UPDATE outbox SET dead=1, attempts=attempts+1, last_error=? WHERE id=?", (error[:500], row_id))
        self.last_error = error[:500]

    def flush_once(self) -> int:
        """Tenta entregar o que está vencido. Retorna quantos itens saíram da fila."""
        before = self.delivered
        rows = self._due("passage", self.batch_size)
        if rows:
            body = {"passages": [json.loads(p) for _, _, p, _ in rows]}
            try:
                response = self._post(f"{self.base_url}/api/events/batch", body)
                if response.status_code >= 500:
                    self._retry(rows, f"HTTP {response.status_code}")
                elif response.status_code >= 400:
                    # Lote inteiro recusado (validação): isola item a item na próxima volta.
                    for row in rows:
                        self._kill(row[0], f"HTTP {response.status_code}: {response.text[:200]}")
                else:
                    results = {r.get("passageUid"): r for r in response.json().get("results", [])}
                    done, retry = [], []
                    for row in rows:
                        result = results.get(row[1])
                        status = result.get("status") if result else None
                        if status in ("created", "duplicate"):
                            done.append(row[0])
                        elif status == "rejected":
                            self._kill(row[0], result.get("error") or "rejeitado")
                        else:
                            retry.append(row)
                    self._delete(done)
                    if retry:
                        self._retry(retry, "falha parcial no lote")
            except Exception as exc:  # rede fora, timeout, JSON inválido
                self._retry(rows, f"{type(exc).__name__}: {exc}")

        for row in self._due("camera_status", 50):
            payload = json.loads(row[2])
            camera_id = payload.pop("cameraId")
            try:
                response = self._post(f"{self.base_url}/api/cameras/{camera_id}/status", payload)
                if response.status_code < 300:
                    self._delete([row[0]])
                elif response.status_code in (400, 404, 422):
                    self._kill(row[0], f"HTTP {response.status_code}")
                else:
                    self._retry([row], f"HTTP {response.status_code}")
            except Exception as exc:
                self._retry([row], f"{type(exc).__name__}: {exc}")
        return self.delivered - before

    def _run(self, interval: float):
        while not self._stop.is_set():
            try:
                self.flush_once()
            except Exception as exc:
                self.last_error = f"{type(exc).__name__}: {exc}"
            self._wake.wait(interval)
            self._wake.clear()

    def start(self, interval: float = 1.0):
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, args=(interval,), daemon=True, name="outbox")
        self._thread.start()

    def stop(self):
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=5)
