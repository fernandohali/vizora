"""Ensure OpenCV Zoo YuNet and SFace ONNX models are present and verified.

Licenses:
- face_detection_yunet_2023mar.onnx: MIT License (OpenCV Zoo)
- face_recognition_sface_2021dec.onnx: Apache-2.0 License (OpenCV Zoo)
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import urllib.request
from pathlib import Path
from typing import Dict

MODEL_SPECS: Dict[str, Dict[str, object]] = {
    "face_detection_yunet_2023mar.onnx": {
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        "sha256": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
        "min_bytes": 150_000,
        "license": "MIT",
    },
    "face_recognition_sface_2021dec.onnx": {
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
        "sha256": "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
        "min_bytes": 30_000_000,
        "license": "Apache-2.0",
    },
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def verify_or_download(models_dir: Path, force: bool = False, check_only: bool = False) -> bool:
    models_dir.mkdir(parents=True, exist_ok=True)
    all_ok = True

    for filename, spec in MODEL_SPECS.items():
        target = models_dir / filename
        expected_sha = str(spec["sha256"]).lower()
        min_bytes = int(spec["min_bytes"])

        valid = target.exists() and target.stat().st_size >= min_bytes
        if valid and not force:
            actual_sha = sha256_file(target)
            if actual_sha == expected_sha:
                print(f"[OK] {filename} ({target.stat().st_size} bytes, {spec['license']})")
                continue
            print(f"[WARN] {filename} SHA256 mismatch: expected {expected_sha}, got {actual_sha}")
            valid = False

        if check_only:
            print(f"[MISSING/INVALID] {filename} at {target}")
            all_ok = False
            continue

        url = str(spec["url"])
        tmp = target.with_suffix(".onnx.tmp")
        print(f"[DOWNLOAD] {filename} from {url} ...")
        urllib.request.urlretrieve(url, tmp)
        actual_sha = sha256_file(tmp)
        if actual_sha != expected_sha:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(
                f"Downloaded {filename} failed SHA256 check: expected {expected_sha}, got {actual_sha}"
            )
        os.replace(tmp, target)
        print(f"[VERIFIED] {filename} -> {target} ({target.stat().st_size} bytes)")

    return all_ok


def main() -> int:
    default_dir = Path(__file__).resolve().parents[1] / "models"
    parser = argparse.ArgumentParser(description="Verify or download YuNet + SFace ONNX models.")
    parser.add_argument("--models-dir", type=Path, default=default_dir)
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--check", action="store_true", help="Only verify files without downloading.")
    args = parser.parse_args()

    ok = verify_or_download(args.models_dir, force=args.force, check_only=args.check)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
