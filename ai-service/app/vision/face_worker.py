"""Asynchronous bounded facial quality & validation worker.

Keeps 7-camera YOLO batch inference and ByteTrack loops completely non-blocking:
- Receives compact upper-body person crops via `.offer(...)`.
- Drops oldest/stale queued work under 120-person load surges instead of stalling cameras.
- Smart per-track sampling & cache prevents analyzing the same face on every frame.
- Tracks latency, queue depth, dropped count, CPU RAM, and CUDA VRAM telemetry.
"""

from __future__ import annotations

import logging
import os
import queue
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Callable, Dict, Iterable, List, Optional, Tuple

import cv2
import numpy as np

from .face_engine import BaseFaceEngine, create_face_engine
from .face_quality import FaceQualityConfig, FaceQualityResult, assess_face_quality
from .face_validation import (
    AuthorizedIdentity,
    TrackFaceAccumulator,
    ValidationOutcome,
    ValidationPolicy,
)

log = logging.getLogger("ueflux.face_worker")


@dataclass
class FaceTask:
    track_key: str  # temporary session global_id or cam:tracker_id
    camera_id: str
    tracker_id: int
    person_crop_bgr: np.ndarray
    crop_origin: Tuple[int, int]  # x1, y1 in full frame
    other_person_boxes_local: List[Tuple[float, float, float, float]] = field(default_factory=list)
    captured_at: float = 0.0
    entered: bool = False
    passages_count: int = 0
    prefer_save_snapshot: bool = True


@dataclass
class FaceProcessedResult:
    track_key: str
    camera_id: str
    tracker_id: int
    outcome: ValidationOutcome
    quality: Optional[FaceQualityResult]
    sample_status: str  # VALIDATED | CAPTURED | REJECTED | DETECTED
    sample_image_path: Optional[str]
    embedding: Optional[np.ndarray]
    latency_ms: float
    informative: bool
    reason: str


class AsyncFaceProcessor:
    def __init__(
        self,
        engine: Optional[BaseFaceEngine] = None,
        quality_config: Optional[FaceQualityConfig] = None,
        policy: Optional[ValidationPolicy] = None,
        max_queue_size: int = 48,
        min_track_interval_s: float = 0.75,
        confirmed_interval_s: float = 3.0,
        snapshot_saver: Optional[Callable[[np.ndarray, str, int, Tuple[int, int, int, int], FaceQualityResult], Optional[str]]] = None,
        result_callback: Optional[Callable[[FaceProcessedResult], None]] = None,
        start_thread: bool = True,
    ) -> None:
        self.engine = engine or create_face_engine()
        self.quality_config = quality_config or FaceQualityConfig()
        self.policy = policy or ValidationPolicy()
        self.max_queue_size = max(4, int(max_queue_size))
        self.min_track_interval_s = float(min_track_interval_s)
        self.confirmed_interval_s = float(confirmed_interval_s)
        self.snapshot_saver = snapshot_saver
        self.result_callback = result_callback

        self._queue: queue.Queue[FaceTask] = queue.Queue(maxsize=self.max_queue_size)
        self._pending_keys: set[str] = set()
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None

        self._accumulators: Dict[str, TrackFaceAccumulator] = {}
        self._outcomes: Dict[str, ValidationOutcome] = {}
        self._last_offered_at: Dict[str, float] = {}
        self._authorized_gallery: List[AuthorizedIdentity] = []

        # Telemetry counters
        self._latencies_ms: deque[float] = deque(maxlen=200)
        self._processed_total: int = 0
        self._accepted_samples_total: int = 0
        self._rejected_samples_total: int = 0
        self._skipped_cache_total: int = 0
        self._dropped_queue_total: int = 0
        self._last_worker_error: Optional[str] = None

        if start_thread:
            self.start()

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run_loop, name="ueflux-face-worker", daemon=True)
        self._thread.start()

    def stop(self, timeout_s: float = 2.0) -> None:
        self._stop_event.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=timeout_s)

    def set_policy(self, policy: ValidationPolicy) -> None:
        with self._lock:
            self.policy = policy

    def update_authorized_gallery(self, entries: Iterable[AuthorizedIdentity]) -> int:
        valid = [e for e in entries if e.is_valid()]
        with self._lock:
            self._authorized_gallery = valid
        return len(valid)

    def get_outcome(self, track_key: str) -> Optional[ValidationOutcome]:
        with self._lock:
            return self._outcomes.get(track_key)

    def get_centroid(self, track_key: str) -> Optional[np.ndarray]:
        with self._lock:
            acc = self._accumulators.get(track_key)
            pol = self.policy
            if not acc or not acc.samples:
                return None
            centroid, _, divergent = acc.compute_centroid_and_consistency(pol)
            if divergent:
                return None
            return centroid

    def merge_or_alias_track(self, old_key: str, new_key: str) -> None:
        if not old_key or not new_key or old_key == new_key:
            return
        with self._lock:
            old_acc = self._accumulators.pop(old_key, None)
            if old_acc:
                target = self._accumulators.get(new_key)
                if target is None:
                    old_acc.track_key = new_key
                    self._accumulators[new_key] = old_acc
                else:
                    for s in old_acc.samples:
                        target.samples.append(s)
                    target.samples.sort(key=lambda x: x.captured_at)
                    target.samples = target.samples[-self.policy.max_samples_per_track :]
            if old_key in self._outcomes and new_key not in self._outcomes:
                self._outcomes[new_key] = self._outcomes.pop(old_key)

    def remove_track(self, track_key: str) -> None:
        with self._lock:
            self._accumulators.pop(track_key, None)
            self._outcomes.pop(track_key, None)
            self._last_offered_at.pop(track_key, None)

    def clear_all(self) -> None:
        with self._lock:
            self._accumulators.clear()
            self._outcomes.clear()
            self._last_offered_at.clear()
            self._pending_keys.clear()
        while True:
            try:
                self._queue.get_nowait()
                self._queue.task_done()
            except queue.Empty:
                break

    def offer(self, task: FaceTask) -> bool:
        """Queue upper-body crop if track needs new facial evidence. Never blocks caller."""
        now_ts = task.captured_at or time.time()
        with self._lock:
            if task.track_key in self._pending_keys:
                self._skipped_cache_total += 1
                return False

            last_ts = self._last_offered_at.get(task.track_key, 0.0)
            outcome = self._outcomes.get(task.track_key)
            acc = self._accumulators.get(task.track_key)
            interval = self.min_track_interval_s
            if outcome and outcome.state == "CONFIRMED_IDENTITY":
                interval = self.confirmed_interval_s
            elif acc and len(acc.samples) >= self.policy.min_confirm_frames:
                interval = max(self.min_track_interval_s, 1.5)

            if (now_ts - last_ts) < interval:
                self._skipped_cache_total += 1
                return False

        # Drop stale oldest task when saturated so 7-camera pipeline keeps smooth latency
        if self._queue.full():
            try:
                dropped = self._queue.get_nowait()
                with self._lock:
                    self._pending_keys.discard(dropped.track_key)
                    self._dropped_queue_total += 1
                self._queue.task_done()
            except queue.Empty:
                pass

        try:
            self._queue.put_nowait(task)
            with self._lock:
                self._pending_keys.add(task.track_key)
                self._last_offered_at[task.track_key] = now_ts
            return True
        except queue.Full:
            with self._lock:
                self._dropped_queue_total += 1
            return False

    def drain(self, timeout_s: float = 3.0) -> None:
        deadline = time.time() + max(0.1, timeout_s)
        while time.time() < deadline:
            if self._queue.unfinished_tasks == 0:
                return
            time.sleep(0.01)

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                task = self._queue.get(timeout=0.15)
            except queue.Empty:
                continue
            try:
                res = self.process_task(task)
                if res and self.result_callback:
                    self.result_callback(res)
            except Exception as exc:
                self._last_worker_error = str(exc)
                log.debug("AsyncFaceProcessor loop error: %s", exc)
            finally:
                with self._lock:
                    self._pending_keys.discard(task.track_key)
                self._queue.task_done()

    def process_task(self, task: FaceTask) -> Optional[FaceProcessedResult]:
        t0 = time.perf_counter()
        crop = task.person_crop_bgr
        now_ts = task.captured_at or time.time()

        with self._lock:
            acc = self._accumulators.setdefault(task.track_key, TrackFaceAccumulator(task.track_key))
            gallery = list(self._authorized_gallery)
            policy = self.policy

        if crop is None or crop.size == 0:
            outcome = acc.evaluate(gallery, policy)
            with self._lock:
                self._outcomes[task.track_key] = outcome
            return None

        dets = self.engine.detect(crop, score_threshold=0.50)
        if not dets:
            latency_ms = (time.perf_counter() - t0) * 1000.0
            with self._lock:
                self._processed_total += 1
                self._latencies_ms.append(latency_ms)
                outcome = acc.evaluate(gallery, policy)
                self._outcomes[task.track_key] = outcome
            return FaceProcessedResult(
                track_key=task.track_key,
                camera_id=task.camera_id,
                tracker_id=task.tracker_id,
                outcome=outcome,
                quality=None,
                sample_status="DETECTED",
                sample_image_path=None,
                embedding=None,
                latency_ms=latency_ms,
                informative=False,
                reason="no_face_detected",
            )

        best_det = dets[0]
        quality = assess_face_quality(
            crop,
            best_det.box,
            best_det.score,
            best_det.landmarks,
            other_person_boxes=task.other_person_boxes_local,
            config=self.quality_config,
        )

        # Handle suboptimal detections without polluting biometric references
        if not quality.accepted:
            saved_path: Optional[str] = None
            sample_status = "REJECTED"
            # Save at most one best fallback operational photo if face resolution is readable
            if (
                task.prefer_save_snapshot
                and self.snapshot_saver is not None
                and acc.best_rejected_path is None
                and quality.resolution_w >= 20
                and quality.resolution_h >= 24
                and best_det.score >= 0.62
            ):
                x1, y1, x2, y2 = [int(round(v)) for v in best_det.box]
                saved_path = self.snapshot_saver(crop, task.camera_id, task.tracker_id, (x1, y1, x2, y2), quality)
                if saved_path:
                    sample_status = "CAPTURED"

            acc.note_detection_only(best_det.score, saved_path, quality.quality_score)
            outcome = acc.evaluate(gallery, policy)
            latency_ms = (time.perf_counter() - t0) * 1000.0
            with self._lock:
                self._processed_total += 1
                self._rejected_samples_total += 1
                self._latencies_ms.append(latency_ms)
                self._outcomes[task.track_key] = outcome

            return FaceProcessedResult(
                track_key=task.track_key,
                camera_id=task.camera_id,
                tracker_id=task.tracker_id,
                outcome=outcome,
                quality=quality,
                sample_status=sample_status,
                sample_image_path=saved_path,
                embedding=None,
                latency_ms=latency_ms,
                informative=False,
                reason=",".join(quality.rejection_reasons) or "quality_rejected",
            )

        informative, info_reason = acc.should_accept_sample(quality, now_ts, self.quality_config)
        if not informative:
            outcome = acc.evaluate(gallery, policy)
            latency_ms = (time.perf_counter() - t0) * 1000.0
            with self._lock:
                self._processed_total += 1
                self._skipped_cache_total += 1
                self._latencies_ms.append(latency_ms)
                self._outcomes[task.track_key] = outcome
            return FaceProcessedResult(
                track_key=task.track_key,
                camera_id=task.camera_id,
                tracker_id=task.tracker_id,
                outcome=outcome,
                quality=quality,
                sample_status="VALIDATED",
                sample_image_path=None,
                embedding=None,
                latency_ms=latency_ms,
                informative=False,
                reason=info_reason,
            )

        embedding = self.engine.extract_embedding(crop, best_det)
        if embedding is None:
            latency_ms = (time.perf_counter() - t0) * 1000.0
            with self._lock:
                self._processed_total += 1
                self._rejected_samples_total += 1
                self._latencies_ms.append(latency_ms)
                outcome = acc.evaluate(gallery, policy)
                self._outcomes[task.track_key] = outcome
            return FaceProcessedResult(
                track_key=task.track_key,
                camera_id=task.camera_id,
                tracker_id=task.tracker_id,
                outcome=outcome,
                quality=quality,
                sample_status="REJECTED",
                sample_image_path=None,
                embedding=None,
                latency_ms=latency_ms,
                informative=False,
                reason="embedding_extraction_failed",
            )

        saved_path = None
        if task.prefer_save_snapshot and self.snapshot_saver is not None:
            x1, y1, x2, y2 = [int(round(v)) for v in best_det.box]
            saved_path = self.snapshot_saver(crop, task.camera_id, task.tracker_id, (x1, y1, x2, y2), quality)

        acc.add_validated_sample(
            quality=quality,
            embedding=embedding,
            camera_id=task.camera_id,
            now_ts=now_ts,
            image_path=saved_path,
            max_samples=policy.max_samples_per_track,
        )
        outcome = acc.evaluate(gallery, policy)
        latency_ms = (time.perf_counter() - t0) * 1000.0
        with self._lock:
            self._processed_total += 1
            self._accepted_samples_total += 1
            self._latencies_ms.append(latency_ms)
            self._outcomes[task.track_key] = outcome

        return FaceProcessedResult(
            track_key=task.track_key,
            camera_id=task.camera_id,
            tracker_id=task.tracker_id,
            outcome=outcome,
            quality=quality,
            sample_status="VALIDATED",
            sample_image_path=saved_path,
            embedding=embedding,
            latency_ms=latency_ms,
            informative=True,
            reason=info_reason,
        )

    def get_metrics(self) -> Dict[str, object]:
        with self._lock:
            lats = list(self._latencies_ms)
            tracked_count = len(self._accumulators)
            validated_tracks = sum(1 for a in self._accumulators.values() if len(a.samples) > 0)
            outcomes_snapshot = list(self._outcomes.values())

        mean_lat = float(np.mean(lats)) if lats else 0.0
        p95_lat = float(np.percentile(lats, 95)) if lats else 0.0

        # GPU VRAM & CPU RAM telemetry (best-effort)
        gpu_stats: Dict[str, object] = {"cudaAvailable": False}
        try:
            import torch

            if torch.cuda.is_available():
                free_b, total_b = torch.cuda.mem_get_info()
                gpu_stats = {
                    "cudaAvailable": True,
                    "deviceName": torch.cuda.get_device_name(0),
                    "allocatedMb": round(torch.cuda.memory_allocated(0) / (1024 * 1024), 1),
                    "reservedMb": round(torch.cuda.memory_reserved(0) / (1024 * 1024), 1),
                    "freeMb": round(free_b / (1024 * 1024), 1),
                    "totalMb": round(total_b / (1024 * 1024), 1),
                }
        except Exception:
            pass

        rss_mb = None
        cpu_percent = None
        try:
            import psutil  # type: ignore

            proc = psutil.Process(os.getpid())
            rss_mb = round(proc.memory_info().rss / (1024 * 1024), 1)
            cpu_percent = round(proc.cpu_percent(interval=None), 1)
        except Exception:
            try:
                with open("/proc/self/statm", "r", encoding="utf-8") as f:
                    pages = int(f.read().split()[1])
                rss_mb = round((pages * os.sysconf("SC_PAGE_SIZE")) / (1024 * 1024), 1)
            except Exception:
                pass

        return {
            "engine": self.engine.metadata(),
            "queueSize": self._queue.qsize(),
            "maxQueueSize": self.max_queue_size,
            "processedTotal": self._processed_total,
            "acceptedSamplesTotal": self._accepted_samples_total,
            "rejectedSamplesTotal": self._rejected_samples_total,
            "skippedCacheTotal": self._skipped_cache_total,
            "droppedQueueTotal": self._dropped_queue_total,
            "meanLatencyMs": round(mean_lat, 2),
            "p95LatencyMs": round(p95_lat, 2),
            "trackedFaces": tracked_count,
            "validatedTracks": validated_tracks,
            "pendingProbableMatches": sum(1 for o in outcomes_snapshot if o.state == "PROBABLE_MATCH"),
            "confirmedTracks": sum(1 for o in outcomes_snapshot if o.state == "CONFIRMED_IDENTITY"),
            "rssMb": rss_mb,
            "cpuPercent": cpu_percent,
            "gpu": gpu_stats,
            "lastError": self._last_worker_error,
        }

