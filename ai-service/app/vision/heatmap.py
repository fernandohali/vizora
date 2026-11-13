"""Zonas de calor: acumula onde as pessoas pisam em cada câmera.

Cada câmera tem uma grade (GRID_W x GRID_H) sobre a imagem normalizada (0..1).
Cada pessoa rastreada (não estática) soma à célula dos pés o tempo do quadro em
segundos, então o valor de uma célula é "pessoa-segundos" de permanência ali,
independente do FPS. Os valores ficam em blocos de 1 minuto para consultar
qualquer janela (ex.: últimos 15 min, 1 h, hoje) e são guardados em disco para
sobreviver a reinícios. Nenhuma identidade é guardada: só contagens por célula.
"""
from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Dict, Optional, Tuple

import numpy as np

GRID_W = 64
GRID_H = 36
RETENTION_MIN = int(os.getenv("UEFLUX_HEATMAP_RETENTION_MIN", str(24 * 60)))
SAVE_EVERY_S = 120
MAX_DT_S = 1.0


class HeatmapStore:
    def __init__(self, path: Optional[Path] = None):
        self.path = path
        self._lock = threading.Lock()
        self._buckets: Dict[str, Dict[int, np.ndarray]] = {}
        self._last_frame: Dict[str, Tuple[float, float]] = {}  # cam -> (frame_ts, dt)
        self._last_save = time.monotonic()
        self._load()

    # ---------------------------------------------------------------- escrita
    def add(self, camera_id: str, foot: Tuple[float, float], frame_ts: float) -> None:
        """Soma a permanência de um pé (x, y normalizados) no quadro `frame_ts`
        (relógio monotônico do quadro; todos os pés do mesmo quadro usam o mesmo)."""
        fx, fy = float(foot[0]), float(foot[1])
        if not (0.0 <= fx <= 1.0 and 0.0 <= fy <= 1.0):
            return
        with self._lock:
            last = self._last_frame.get(camera_id)
            if last is None:
                dt = 0.0
            elif last[0] == frame_ts:
                dt = last[1]
            else:
                dt = min(MAX_DT_S, max(0.0, frame_ts - last[0]))
            if last is None or last[0] != frame_ts:
                self._last_frame[camera_id] = (frame_ts, dt)
            if dt <= 0:
                return
            minute = int(time.time() // 60)
            cam = self._buckets.setdefault(camera_id, {})
            grid = cam.get(minute)
            if grid is None:
                grid = cam[minute] = np.zeros((GRID_H, GRID_W), dtype=np.float32)
                self._prune_locked(minute)
            ix = min(GRID_W - 1, int(fx * GRID_W))
            iy = min(GRID_H - 1, int(fy * GRID_H))
            grid[iy, ix] += dt
        if time.monotonic() - self._last_save > SAVE_EVERY_S:
            self.save()

    def reset(self, camera_id: Optional[str] = None) -> None:
        with self._lock:
            if camera_id:
                self._buckets.pop(camera_id, None)
            else:
                self._buckets.clear()
        self.save()

    # ---------------------------------------------------------------- leitura
    def query(self, window_min: int) -> dict:
        now_min = int(time.time() // 60)
        first = now_min - max(1, int(window_min)) + 1
        cameras = {}
        with self._lock:
            for cam_id, buckets in self._buckets.items():
                total = np.zeros((GRID_H, GRID_W), dtype=np.float32)
                for minute, grid in buckets.items():
                    if minute >= first:
                        total += grid
                if not total.any():
                    continue
                ys, xs = np.nonzero(total)
                cameras[cam_id] = {
                    "cells": [[int(x), int(y), round(float(total[y, x]), 2)] for y, x in zip(ys, xs)],
                    "max": round(float(total.max()), 2),
                    "person_seconds": round(float(total.sum()), 1),
                }
        return {"grid": [GRID_W, GRID_H], "window_min": int(window_min), "cameras": cameras}

    # ------------------------------------------------------------ persistência
    def _prune_locked(self, now_min: int) -> None:
        oldest = now_min - RETENTION_MIN
        for buckets in self._buckets.values():
            for minute in [m for m in buckets if m < oldest]:
                del buckets[minute]

    def save(self) -> None:
        if not self.path:
            return
        with self._lock:
            arrays = {f"{cam}|{minute}": grid.copy()
                      for cam, buckets in self._buckets.items() for minute, grid in buckets.items()}
            self._last_save = time.monotonic()
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_name(self.path.stem + ".tmp.npz")
            np.savez_compressed(tmp, **arrays) if arrays else np.savez_compressed(tmp, empty=np.zeros(1))
            os.replace(tmp, self.path)
        except Exception:
            pass

    def _load(self) -> None:
        if not self.path or not self.path.exists():
            return
        try:
            oldest = int(time.time() // 60) - RETENTION_MIN
            with np.load(self.path) as data:
                for key in data.files:
                    if "|" not in key:
                        continue
                    cam, minute = key.rsplit("|", 1)
                    if int(minute) >= oldest and data[key].shape == (GRID_H, GRID_W):
                        self._buckets.setdefault(cam, {})[int(minute)] = data[key].astype(np.float32)
        except Exception:
            self._buckets = {}


HEATMAP = HeatmapStore(Path(os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots")) / "heatmap_buckets.npz")
