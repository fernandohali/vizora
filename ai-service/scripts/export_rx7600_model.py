"""Export the portal's YOLO11-seg checkpoint to Windows ML ONNX."""

import os
import shutil
import sys
from pathlib import Path

AI_SERVICE_DIR = Path(__file__).resolve().parents[1]
MODEL_DIR = AI_SERVICE_DIR / "models"
MODEL_PATH = MODEL_DIR / "yolo11n-seg.onnx"


def main() -> int:
    if sys.platform != "win32":
        raise SystemExit("Este exportador foi preparado para execucao nativa no Windows.")
    if sys.getwindowsversion().build < 26100:
        raise SystemExit("Windows ML para GPU requer Windows 11 24H2 (build 26100) ou superior.")

    import numpy as np
    import torch
    from ultralytics import YOLO

    torch.set_num_threads(max(1, int(os.getenv("UEFLUX_TORCH_THREADS", "2"))))
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    source = os.getenv("UEFLUX_SOURCE_MODEL", "yolo11n-seg.pt")
    inference_size = max(320, int(os.getenv("UEFLUX_INFERENCE_SIZE", "384")))

    original_cwd = Path.cwd()
    try:
        os.chdir(MODEL_DIR)
        model = YOLO(source)
        exported = Path(model.export(
            format="onnx",
            imgsz=inference_size,
            dynamic=False,
            simplify=False,
            opset=17,
            device="cpu",
        )).resolve()
    finally:
        os.chdir(original_cwd)

    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    if exported != MODEL_PATH.resolve():
        shutil.copy2(exported, MODEL_PATH)

    runtime_model = YOLO(str(MODEL_PATH))
    runtime_model(
        np.zeros((inference_size, inference_size, 3), dtype=np.uint8),
        imgsz=inference_size,
        conf=0.20,
        classes=[0],
        verbose=False,
    )
    predictor_model = getattr(getattr(runtime_model, "predictor", None), "model", None)
    backend = getattr(predictor_model, "backend", None)
    session = getattr(backend, "session", None)
    providers = session.get_providers() if session is not None else []

    print(f"Modelo: {MODEL_PATH}")
    print(f"Entrada: {inference_size}px")
    print(f"Provedores reportados: {providers or 'indisponiveis'}")
    if not providers or providers == ["CPUExecutionProvider"]:
        print("AVISO: a inferencia terminou sem confirmar um provedor de GPU.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
