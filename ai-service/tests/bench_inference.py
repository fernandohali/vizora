"""Mede o tempo de inferência do YOLO numa imagem real (CPU x GPU).

Uso: BENCH_IMAGE=/caminho/quadro.jpg BENCH_MODEL=/app/models/yolo11n-seg.pt \
     BENCH_DEVICE=cuda:0 BENCH_SIZES=384,640 python tests/bench_inference.py
"""
import os
import statistics
import time

import cv2
import torch
from ultralytics import YOLO

image = cv2.imread(os.environ["BENCH_IMAGE"])
model_path = os.environ.get("BENCH_MODEL", "/app/models/yolo11n-seg.pt")
device = os.environ.get("BENCH_DEVICE", "cpu")
sizes = [int(s) for s in os.environ.get("BENCH_SIZES", "384,640").split(",")]
runs = int(os.environ.get("BENCH_RUNS", "40"))

model = YOLO(model_path)
label = torch.cuda.get_device_name(0) if device.startswith("cuda") else "CPU"
for size in sizes:
    kwargs = dict(classes=[0], conf=0.32, imgsz=size, verbose=False)
    if not model_path.rstrip("/").endswith("_openvino_model"):
        kwargs.update(device=device, half=device != "cpu")
    for _ in range(5):  # aquecimento
        model(image, **kwargs)
    times, people = [], 0
    for _ in range(runs):
        start = time.perf_counter()
        result = model(image, **kwargs)[0]
        times.append((time.perf_counter() - start) * 1000)
        people = len(result.boxes)
    print(f"{os.path.basename(model_path.rstrip('/')):28} {label:26} imgsz={size:4} "
          f"mediana={statistics.median(times):6.1f} ms  p95={sorted(times)[int(runs * .95) - 1]:6.1f} ms  "
          f"pessoas={people}")
