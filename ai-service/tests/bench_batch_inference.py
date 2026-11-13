"""Benchmark da inferência em lote: batch 1, 2, 4 e 7 com quadros reais.

Mede duas coisas:
1. Lote direto: uma chamada de predict com N quadros (latência e FPS agregado).
2. Câmeras simuladas: N threads, uma por câmera, enviando quadros ao motor
   compartilhado ao mesmo tempo, como no serviço (FPS agregado, por câmera e
   tamanho médio do lote).

Quadros: BENCH_RTSP com URLs separadas por vírgula (um quadro de cada câmera),
ou BENCH_IMAGES com caminhos de imagens. Sem nenhum dos dois usa quadros
sintéticos, que só servem para testar o caminho da GPU.

Uso dentro do ai-service:
    BENCH_RTSP=rtsp://127.0.0.1:8554/cam1,rtsp://... BENCH_MODEL=yolo26n.pt \
    python tests/bench_batch_inference.py
Variáveis: BENCH_DEVICE (cuda:0), BENCH_SIZE (640), BENCH_BATCHES (1,2,4,7),
BENCH_RUNS (30), BENCH_SECONDS (10), BENCH_WAIT_MS (4).
"""
import os
import statistics
import threading
import time

import cv2
import numpy as np
import torch
from ultralytics import YOLO

from app.vision.batch_inference import BatchInferenceEngine


def load_frames():
    frames = []
    for url in filter(None, os.environ.get("BENCH_RTSP", "").split(",")):
        capture = cv2.VideoCapture(url.strip())
        ok, frame = capture.read()
        capture.release()
        if ok:
            frames.append(frame)
        else:
            print(f"aviso: sem quadro de {url.split('@')[-1]}")
    for path in filter(None, os.environ.get("BENCH_IMAGES", "").split(",")):
        frame = cv2.imread(path.strip())
        if frame is not None:
            frames.append(frame)
    if frames:
        return frames, "reais"
    rng = np.random.default_rng(0)
    return [rng.integers(0, 255, (720, 1280, 3), dtype=np.uint8) for _ in range(7)], "sintéticos"


def pick(frames, count):
    return [frames[i % len(frames)] for i in range(count)]


def main():
    model_path = os.environ.get("BENCH_MODEL", "yolo26n.pt")
    device = os.environ.get("BENCH_DEVICE", "cuda:0")
    imgsz = int(os.environ.get("BENCH_SIZE", "640"))
    batches = [int(b) for b in os.environ.get("BENCH_BATCHES", "1,2,4,7").split(",")]
    runs = int(os.environ.get("BENCH_RUNS", "30"))
    seconds = float(os.environ.get("BENCH_SECONDS", "10"))
    wait_ms = float(os.environ.get("BENCH_WAIT_MS", "4"))
    half = device != "cpu"
    cuda = device.startswith("cuda")

    frames, kind = load_frames()
    model = YOLO(model_path)
    label = torch.cuda.get_device_name(0) if cuda else "CPU"
    print(f"modelo={os.path.basename(model_path)} dispositivo={label} imgsz={imgsz} "
          f"FP16={half} quadros={len(frames)} ({kind})")

    def predict(images, conf=0.32):
        return model.predict(source=images, classes=[0], conf=conf, imgsz=imgsz,
                             device=device, half=half, verbose=False)

    def sync():
        if cuda:
            torch.cuda.synchronize()

    print("\n1) Lote direto")
    baseline = None
    for size in batches:
        images = pick(frames, size)
        for _ in range(5):
            predict(images)
        if cuda:
            torch.cuda.reset_peak_memory_stats()
        times = []
        for _ in range(runs):
            sync()
            start = time.perf_counter()
            results = predict(images)
            sync()
            times.append((time.perf_counter() - start) * 1000)
        median = statistics.median(times)
        fps = size * 1000 / median
        baseline = baseline or fps
        vram = torch.cuda.max_memory_allocated() / 1e6 if cuda else 0
        people = sum(len(r.boxes) for r in results)
        print(f"batch={size}  mediana={median:6.1f} ms  p95={sorted(times)[int(runs * .95) - 1]:6.1f} ms  "
              f"FPS agregado={fps:6.1f}  ganho={fps / baseline:4.2f}x  VRAM pico={vram:5.0f} MB  "
              f"pessoas={people}")

    print("\n2) Câmeras simuladas pelo motor compartilhado")
    for size in batches:
        engine = BatchInferenceEngine(predict, max_batch=size, max_wait_ms=wait_ms)
        cameras = pick(frames, 7)
        counts = [0] * len(cameras)
        latencies = [[] for _ in cameras]
        stop_at = time.perf_counter() + seconds

        def camera(index):
            while time.perf_counter() < stop_at:
                start = time.perf_counter()
                engine.infer(cameras[index], 0.32, timeout=30)
                latencies[index].append((time.perf_counter() - start) * 1000)
                counts[index] += 1

        threads = [threading.Thread(target=camera, args=(i,)) for i in range(len(cameras))]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        stats = engine.stats()
        engine.stop()
        total = sum(counts)
        all_latencies = [value for values in latencies for value in values]
        print(f"lote até {size}: FPS agregado={total / seconds:6.1f}  "
              f"por câmera={min(counts) / seconds:5.1f}-{max(counts) / seconds:5.1f}  "
              f"lote médio={stats['avg_batch']:4.2f}  "
              f"latência p50={statistics.median(all_latencies):6.1f} ms  erros={stats['errors']}")


if __name__ == "__main__":
    main()
