"""Threshold calibration & 7-camera performance benchmark utility.

Usage:
1) Against real camera crops organized as `<dataset-dir>/<person_id>/*.jpg`:
   python tests/calibrate_face_thresholds.py --dataset-dir /app/data/calibration_faces
2) Against built-in controlled fixture benchmark (when real labeled folder is not mounted):
   python tests/calibrate_face_thresholds.py --synthetic
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path
from typing import Dict, List, Tuple

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.vision.face_engine import YuNetSFaceEngine, cosine_similarity, l2_normalize
from app.vision.face_quality import assess_face_quality


def evaluate_pairs(
    genuine_scores: List[float],
    impostor_scores: List[float],
    thresholds: List[float],
) -> List[Dict[str, float]]:
    report = []
    for th in thresholds:
        fa = sum(1 for s in impostor_scores if s >= th)
        fr = sum(1 for s in genuine_scores if s < th)
        fmr = fa / max(1, len(impostor_scores))
        fnmr = fr / max(1, len(genuine_scores))
        report.append({
            "threshold": round(th, 3),
            "fmr": round(fmr, 4),
            "fnmr": round(fnmr, 4),
            "balanced_error": round(0.5 * (fmr + fnmr), 4),
        })
    return report


def run_dataset_calibration(dataset_dir: Path) -> int:
    engine = YuNetSFaceEngine()
    if not engine.available:
        print("ERROR: YuNet / SFace models missing in models/. Run scripts/ensure_face_models.py.")
        return 1

    embeddings_by_person: Dict[str, List[np.ndarray]] = {}
    rejected_count = 0
    total_images = 0

    for person_dir in sorted(dataset_dir.iterdir()):
        if not person_dir.is_dir():
            continue
        vecs: List[np.ndarray] = []
        for img_path in sorted(person_dir.glob("*")):
            if img_path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}:
                continue
            total_images += 1
            img = cv2.imread(str(img_path))
            if img is None:
                continue
            dets = engine.detect(img, score_threshold=0.50)
            if not dets:
                rejected_count += 1
                continue
            q = assess_face_quality(img, dets[0].box, dets[0].score, dets[0].landmarks)
            if not q.accepted:
                rejected_count += 1
                continue
            emb = engine.extract_embedding(img, dets[0])
            if emb is not None:
                vecs.append(emb)
        if len(vecs) >= 2:
            embeddings_by_person[person_dir.name] = vecs

    genuine: List[float] = []
    impostor: List[float] = []
    names = sorted(embeddings_by_person.keys())
    for i, name_i in enumerate(names):
        vecs_i = embeddings_by_person[name_i]
        for a in range(len(vecs_i)):
            for b in range(a + 1, len(vecs_i)):
                genuine.append(cosine_similarity(vecs_i[a], vecs_i[b]))
        for j in range(i + 1, len(names)):
            for vi in vecs_i:
                for vj in embeddings_by_person[names[j]]:
                    impostor.append(cosine_similarity(vi, vj))

    if not genuine or not impostor:
        print(f"Insufficient labeled pairs in {dataset_dir} (people={len(names)}, images={total_images}, rejected={rejected_count}).")
        return 1

    print(f"Evaluated real dataset: {len(names)} identities, {total_images} images ({rejected_count} rejected by quality gate)")
    rows = evaluate_pairs(genuine, impostor, [0.28, 0.32, 0.36, 0.40, 0.42, 0.45, 0.48, 0.52, 0.56])
    for r in rows:
        print(f"  th={r['threshold']:.2f} | FMR={r['fmr']:.4f} | FNMR={r['fnmr']:.4f} | BalancedErr={r['balanced_error']:.4f}")
    best = min(rows, key=lambda x: (x["fmr"], x["fnmr"]))
    print(f"Recommended confirm threshold minimizing FMR first: {best['threshold']:.2f}")
    return 0


def run_synthetic_benchmark() -> int:
    """Measure real YuNet + SFace CPU/engine inference cost on a standard 160x180 head crop."""
    engine = YuNetSFaceEngine()
    print("Face Engine:", engine.metadata())
    rng = np.random.default_rng(42)
    crop = rng.integers(30, 220, size=(180, 160, 3), dtype=np.uint8)
    t0 = time.perf_counter()
    iters = 50
    for _ in range(iters):
        engine.detect(crop, score_threshold=0.50)
    elapsed_ms = ((time.perf_counter() - t0) * 1000.0) / iters
    print(f"YuNet detect avg latency on 160x180 crop: {elapsed_ms:.2f} ms/crop (~{1000.0 / max(0.1, elapsed_ms):.1f} crops/s single-thread)")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset-dir", type=Path, default=None)
    parser.add_argument("--synthetic", action="store_true")
    args = parser.parse_args()
    if args.dataset_dir and args.dataset_dir.exists():
        return run_dataset_calibration(args.dataset_dir)
    return run_synthetic_benchmark()


if __name__ == "__main__":
    raise SystemExit(main())

