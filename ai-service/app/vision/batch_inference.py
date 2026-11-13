"""Inferência em lote compartilhada entre câmeras (microbatches na GPU).

Um único worker de inferência é dono do modelo YOLO: as câmeras enviam o quadro
para uma fila e recebem o resultado do próprio quadro. Só a thread do motor
chama ``predict``, porque a Ultralytics não recomenda usar a mesma instância do
modelo em várias threads ao mesmo tempo.

O motor junta até ``UEFLUX_BATCH_MAX`` quadros (padrão 4). Depois do primeiro
quadro ele espera no máximo ``UEFLUX_BATCH_WAIT_MS`` (padrão 4 ms) por quadros
de outras câmeras; o que já está na fila entra no lote sem espera.

Ligado com ``UEFLUX_BATCH_INFERENCE=1`` e somente com GPU. Desligado, cada
câmera continua com o próprio modelo, como antes.
"""
import os
import queue
import statistics
import threading
import time
from collections import Counter, deque
from concurrent.futures import Future

TRUE_VALUES = ("1", "true", "yes", "on", "sim")


class _Request:
    __slots__ = ("image", "conf", "future", "submitted_at")

    def __init__(self, image, conf):
        self.image = image
        self.conf = float(conf)
        self.future = Future()
        self.submitted_at = time.perf_counter()


def filter_confidence(result, conf):
    """Remove deteções abaixo de ``conf`` de um resultado da Ultralytics.

    O lote roda com a menor confiança pedida; câmeras que pediram mais recebem
    o resultado filtrado, igual ao que receberiam rodando sozinhas.
    """
    boxes = getattr(result, "boxes", None)
    if boxes is None or len(boxes) == 0:
        return result
    keep = boxes.conf >= conf
    if bool(keep.all()):
        return result
    return result[keep]


class BatchInferenceEngine:
    """Fila de quadros + thread única que roda ``predict_fn`` em lotes.

    ``predict_fn(images, conf)`` recebe a lista de imagens do lote e devolve a
    lista de resultados na mesma ordem.
    """

    def __init__(self, predict_fn, max_batch=4, max_wait_ms=4.0, name="ueflux-batch-inference"):
        self.predict_fn = predict_fn
        self.max_batch = max(1, int(max_batch))
        self.max_wait_ms = max(0.0, float(max_wait_ms))
        self._queue = queue.Queue()
        self._stopped = threading.Event()
        self._stats_lock = threading.Lock()
        self._batch_sizes = Counter()
        self._batch_ms = deque(maxlen=100)
        self._wait_ms = deque(maxlen=400)
        self.batches = 0
        self.frames = 0
        self.errors = 0
        self.last_error = None
        self._thread = threading.Thread(target=self._run, name=name, daemon=True)
        self._thread.start()

    @property
    def alive(self):
        return self._thread.is_alive() and not self._stopped.is_set()

    def submit(self, image, conf):
        if self._stopped.is_set():
            raise RuntimeError("Motor de inferência em lote parado")
        request = _Request(image, conf)
        self._queue.put(request)
        return request.future

    def infer(self, image, conf, timeout=10.0):
        """Envia um quadro e espera o resultado dele (levanta TimeoutError se demorar)."""
        return self.submit(image, conf).result(timeout=timeout)

    def stop(self, timeout=3.0):
        self._stopped.set()
        self._queue.put(None)
        self._thread.join(timeout=timeout)
        self._fail_pending(RuntimeError("Motor de inferência em lote parado"))

    def stats(self):
        with self._stats_lock:
            batch_ms = list(self._batch_ms)
            wait_ms = list(self._wait_ms)
            return {
                "enabled": True,
                "max_batch": self.max_batch,
                "max_wait_ms": self.max_wait_ms,
                "batches": self.batches,
                "frames": self.frames,
                "avg_batch": round(self.frames / self.batches, 2) if self.batches else 0.0,
                "batch_sizes": {str(size): count for size, count in sorted(self._batch_sizes.items())},
                "batch_ms_p50": round(statistics.median(batch_ms), 1) if batch_ms else 0.0,
                "queue_wait_ms_p50": round(statistics.median(wait_ms), 1) if wait_ms else 0.0,
                "queue_depth": self._queue.qsize(),
                "errors": self.errors,
                "last_error": self.last_error,
            }

    def _run(self):
        while not self._stopped.is_set():
            try:
                first = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if first is None:
                break
            batch = [first]
            deadline = time.perf_counter() + self.max_wait_ms / 1000
            while len(batch) < self.max_batch:
                remaining = deadline - time.perf_counter()
                try:
                    item = self._queue.get(timeout=remaining) if remaining > 0 else self._queue.get_nowait()
                except queue.Empty:
                    break
                if item is None:
                    self._stopped.set()
                    break
                batch.append(item)
            self._run_batch(batch)
        self._fail_pending(RuntimeError("Motor de inferência em lote parado"))

    def _run_batch(self, batch):
        batch = [request for request in batch if request.future.set_running_or_notify_cancel()]
        if not batch:
            return
        conf = min(request.conf for request in batch)
        started = time.perf_counter()
        try:
            results = list(self.predict_fn([request.image for request in batch], conf))
            if len(results) != len(batch):
                raise RuntimeError(f"Lote com {len(batch)} quadros devolveu {len(results)} resultados")
        except Exception as exc:
            with self._stats_lock:
                self.errors += 1
                self.last_error = f"{type(exc).__name__}: {exc}"
            for request in batch:
                request.future.set_exception(exc)
            return
        finished = time.perf_counter()
        with self._stats_lock:
            self.batches += 1
            self.frames += len(batch)
            self._batch_sizes[len(batch)] += 1
            self._batch_ms.append((finished - started) * 1000)
            self._wait_ms.extend((started - request.submitted_at) * 1000 for request in batch)
        for request, result in zip(batch, results):
            try:
                if request.conf > conf:
                    result = filter_confidence(result, request.conf)
                request.future.set_result(result)
            except Exception as exc:
                request.future.set_exception(exc)

    def _fail_pending(self, exc):
        while True:
            try:
                request = self._queue.get_nowait()
            except queue.Empty:
                return
            if request is not None and request.future.set_running_or_notify_cancel():
                request.future.set_exception(exc)


def batch_inference_enabled(device):
    """Só liga com GPU: na CPU o lote não ajuda e o OpenVINO já divide as threads."""
    if str(device).strip().lower() == "cpu":
        return False
    return os.getenv("UEFLUX_BATCH_INFERENCE", "0").strip().lower() in TRUE_VALUES


def yolo_predict_fn(model_name, device, imgsz, half=True):
    """Carrega o YOLO uma vez e devolve a função de lote usada pelo motor."""
    from ultralytics import YOLO

    model = YOLO(model_name)

    def predict(images, conf):
        return model.predict(source=images, classes=[0], conf=conf, imgsz=imgsz,
                             device=device, half=half, verbose=False)

    return predict


_shared_engines = {}
_shared_lock = threading.Lock()


def get_shared_engine(model_name, device, imgsz, half=True, max_batch=None):
    """Um motor por (modelo, GPU, tamanho): todas as câmeras iguais dividem o mesmo lote.

    ``max_batch`` só vale para quem cria o motor; sem ele usa UEFLUX_BATCH_MAX.
    """
    key = (str(model_name), str(device), int(imgsz), bool(half))
    with _shared_lock:
        engine = _shared_engines.get(key)
        if engine is None or not engine.alive:
            engine = BatchInferenceEngine(
                yolo_predict_fn(model_name, device, imgsz, half),
                max_batch=int(max_batch or os.getenv("UEFLUX_BATCH_MAX", "4")),
                max_wait_ms=float(os.getenv("UEFLUX_BATCH_WAIT_MS", "4")),
            )
            _shared_engines[key] = engine
        return engine
