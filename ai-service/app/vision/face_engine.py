"""Pluggable face detection & embedding backends for UEFlux-IA.

Default production backend:
- Detector: YuNet (`face_detection_yunet_2023mar.onnx`, MIT License, OpenCV Zoo)
- Embeddings: SFace (`face_recognition_sface_2021dec.onnx`, Apache-2.0 License, OpenCV Zoo)

Optional high-accuracy ONNXRuntime backend (when licensed weights & onnxruntime exist):
- Detector: SCRFD (`UEFLUX_SCRFD_MODEL`)
- Embeddings: ArcFace / Glint (`UEFLUX_ARCFACE_MODEL`)

Note: Keep facial inference locks isolated from the main YOLO batch inference lock so
face processing never blocks multi-camera person detection or passage counting.
"""

from __future__ import annotations

import logging
import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np

log = logging.getLogger("ueflux.face_engine")

DEFAULT_MODELS_DIR = Path(__file__).resolve().parents[2] / "models"


@dataclass
class FaceDetection:
    box: Tuple[float, float, float, float]  # x1, y1, x2, y2
    score: float
    landmarks: List[Tuple[float, float]]  # 5 pts: right_eye, left_eye, nose, r_mouth, l_mouth
    raw_row: Optional[np.ndarray] = None


def l2_normalize(vec: Optional[np.ndarray]) -> Optional[np.ndarray]:
    if vec is None:
        return None
    arr = np.asarray(vec, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(arr))
    if norm <= 1e-8 or not np.isfinite(norm):
        return None
    return arr / norm


def cosine_similarity(a: Optional[np.ndarray], b: Optional[np.ndarray]) -> float:
    if a is None or b is None:
        return 0.0
    va = np.asarray(a, dtype=np.float32).reshape(-1)
    vb = np.asarray(b, dtype=np.float32).reshape(-1)
    if va.shape[0] != vb.shape[0] or va.shape[0] == 0:
        return 0.0
    na = float(np.linalg.norm(va))
    nb = float(np.linalg.norm(vb))
    if na <= 1e-8 or nb <= 1e-8:
        return 0.0
    sim = float(np.dot(va, vb) / (na * nb))
    if not np.isfinite(sim):
        return 0.0
    return max(-1.0, min(1.0, sim))


class BaseFaceEngine:
    backend_name: str = "base"
    detector_model: str = "none"
    recognizer_model: str = "none"
    license_info: str = "unknown"
    embedding_dim: int = 128
    default_confirm_threshold: float = 0.42
    default_probable_threshold: float = 0.32

    @property
    def available(self) -> bool:
        return False

    def metadata(self) -> Dict[str, object]:
        return {
            "backend": self.backend_name,
            "detectorModel": self.detector_model,
            "recognizerModel": self.recognizer_model,
            "license": self.license_info,
            "embeddingDim": self.embedding_dim,
            "available": self.available,
            "defaultConfirmThreshold": self.default_confirm_threshold,
            "defaultProbableThreshold": self.default_probable_threshold,
        }

    def detect(self, image_bgr: np.ndarray, score_threshold: float = 0.55) -> List[FaceDetection]:
        return []

    def extract_embedding(
        self, image_bgr: np.ndarray, detection: FaceDetection
    ) -> Optional[np.ndarray]:
        return None


class YuNetSFaceEngine(BaseFaceEngine):
    backend_name = "yunet_sface"
    detector_model = "face_detection_yunet_2023mar"
    recognizer_model = "face_recognition_sface_2021dec"
    license_info = "YuNet (MIT) + SFace (Apache-2.0)"
    embedding_dim = 128
    default_confirm_threshold = 0.42
    default_probable_threshold = 0.32

    def __init__(
        self,
        detector_path: Optional[Path] = None,
        recognizer_path: Optional[Path] = None,
    ) -> None:
        models_dir = Path(os.environ.get("UEFLUX_MODELS_DIR", str(DEFAULT_MODELS_DIR)))
        self.detector_path = Path(
            detector_path or os.environ.get("UEFLUX_YUNET_MODEL", str(models_dir / "face_detection_yunet_2023mar.onnx"))
        )
        self.recognizer_path = Path(
            recognizer_path or os.environ.get("UEFLUX_SFACE_MODEL", str(models_dir / "face_recognition_sface_2021dec.onnx"))
        )
        self._lock = threading.Lock()
        self._detector = None
        self._recognizer = None
        self._load_models()

    def _load_models(self) -> None:
        try:
            if self.detector_path.exists() and hasattr(cv2, "FaceDetectorYN"):
                self._detector = cv2.FaceDetectorYN.create(
                    str(self.detector_path), "", (320, 320), 0.50, 0.30, 500
                )
            else:
                log.warning("YuNet model not found at %s", self.detector_path)
            if self.recognizer_path.exists() and hasattr(cv2, "FaceRecognizerSF"):
                self._recognizer = cv2.FaceRecognizerSF.create(str(self.recognizer_path), "")
            else:
                log.warning("SFace model not found at %s", self.recognizer_path)
        except Exception as exc:
            log.warning("Failed initializing YuNet/SFace models: %s", exc)
            self._detector = None
            self._recognizer = None

    @property
    def available(self) -> bool:
        return self._detector is not None and self._recognizer is not None

    def detect(self, image_bgr: np.ndarray, score_threshold: float = 0.50) -> List[FaceDetection]:
        if self._detector is None or image_bgr is None or image_bgr.size == 0:
            return []
        h, w = image_bgr.shape[:2]
        if w < 16 or h < 16:
            return []
        with self._lock:
            try:
                self._detector.setInputSize((int(w), int(h)))
                self._detector.setScoreThreshold(float(score_threshold))
                _, faces = self._detector.detect(image_bgr)
            except Exception as exc:
                log.debug("YuNet detect error: %s", exc)
                return []

        if faces is None or len(faces) == 0:
            return []

        results: List[FaceDetection] = []
        for row in faces:
            x, y, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
            score = float(row[14]) if len(row) >= 15 else 0.0
            landmarks = [
                (float(row[4]), float(row[5])),
                (float(row[6]), float(row[7])),
                (float(row[8]), float(row[9])),
                (float(row[10]), float(row[11])),
                (float(row[12]), float(row[13])),
            ]
            results.append(
                FaceDetection(
                    box=(x, y, x + bw, y + bh),
                    score=score,
                    landmarks=landmarks,
                    raw_row=row.astype(np.float32).copy(),
                )
            )
        results.sort(key=lambda d: d.score, reverse=True)
        return results

    def extract_embedding(
        self, image_bgr: np.ndarray, detection: FaceDetection
    ) -> Optional[np.ndarray]:
        if self._recognizer is None or image_bgr is None or image_bgr.size == 0:
            return None
        row = detection.raw_row
        if row is None:
            x1, y1, x2, y2 = detection.box
            row_vals = [x1, y1, max(1.0, x2 - x1), max(1.0, y2 - y1)]
            for lx, ly in (detection.landmarks or [(0.0, 0.0)] * 5)[:5]:
                row_vals.extend([lx, ly])
            row_vals.append(detection.score)
            row = np.array(row_vals, dtype=np.float32)

        with self._lock:
            try:
                aligned = self._recognizer.alignCrop(image_bgr, row)
                feat = self._recognizer.feature(aligned)
                return l2_normalize(feat)
            except Exception as exc:
                log.debug("SFace extract_embedding error: %s", exc)
                return None


class SCRFDArcFaceEngine(BaseFaceEngine):
    """Optional SCRFD + ArcFace ONNXRuntime backend.

    Requires `onnxruntime` and valid commercial/institutionally licensed ONNX weights
    pointing to `UEFLUX_SCRFD_MODEL` and `UEFLUX_ARCFACE_MODEL`.
    """

    backend_name = "scrfd_arcface"
    detector_model = "scrfd_onnx"
    recognizer_model = "arcface_onnx"
    license_info = "ONNXRuntime adapter (verify upstream SCRFD/ArcFace model weights license)"
    embedding_dim = 512
    default_confirm_threshold = 0.45
    default_probable_threshold = 0.34

    def __init__(
        self,
        scrfd_path: Optional[Path] = None,
        arcface_path: Optional[Path] = None,
    ) -> None:
        models_dir = Path(os.environ.get("UEFLUX_MODELS_DIR", str(DEFAULT_MODELS_DIR)))
        self.scrfd_path = Path(
            scrfd_path or os.environ.get("UEFLUX_SCRFD_MODEL", str(models_dir / "scrfd_10g_bnkps.onnx"))
        )
        self.arcface_path = Path(
            arcface_path or os.environ.get("UEFLUX_ARCFACE_MODEL", str(models_dir / "arcface_r50.onnx"))
        )
        self._det_sess = None
        self._rec_sess = None
        self._lock = threading.Lock()
        self._load_models()

    def _load_models(self) -> None:
        if not (self.scrfd_path.exists() and self.arcface_path.exists()):
            return
        try:
            import onnxruntime as ort  # type: ignore

            providers = [
                p for p in ("CUDAExecutionProvider", "CPUExecutionProvider")
                if p in ort.get_available_providers()
            ] or ["CPUExecutionProvider"]
            self._det_sess = ort.InferenceSession(str(self.scrfd_path), providers=providers)
            self._rec_sess = ort.InferenceSession(str(self.arcface_path), providers=providers)
        except Exception as exc:
            log.info("SCRFD/ArcFace backend unavailable (%s); fallback to YuNet/SFace.", exc)
            self._det_sess = None
            self._rec_sess = None

    @property
    def available(self) -> bool:
        return self._det_sess is not None and self._rec_sess is not None

    def detect(self, image_bgr: np.ndarray, score_threshold: float = 0.50) -> List[FaceDetection]:
        # Standard SCRFD FPN strides (8, 16, 32) decoding when ONNX session is loaded
        if self._det_sess is None or image_bgr is None or image_bgr.size == 0:
            return []
        try:
            in_name = self._det_sess.get_inputs()[0].name
            in_shape = self._det_sess.get_inputs()[0].shape
            inp_h = int(in_shape[2]) if isinstance(in_shape[2], int) else 640
            inp_w = int(in_shape[3]) if isinstance(in_shape[3], int) else 640
            h, w = image_bgr.shape[:2]
            scale = min(inp_w / w, inp_h / h)
            nw, nh = int(w * scale), int(h * scale)
            resized = cv2.resize(image_bgr, (nw, nh))
            canvas = np.zeros((inp_h, inp_w, 3), dtype=np.uint8)
            canvas[:nh, :nw] = resized
            blob = cv2.dnn.blobFromImage(canvas, 1.0 / 128.0, (inp_w, inp_h), (127.5, 127.5, 127.5), swapRB=True)
            with self._lock:
                outs = self._det_sess.run(None, {in_name: blob})
            fmc = 3
            strides = [8, 16, 32]
            if len(outs) < fmc * 3:
                return []
            dets: List[FaceDetection] = []
            for idx, stride in enumerate(strides):
                scores = outs[idx].reshape(-1)
                bboxes = outs[idx + fmc].reshape(-1, 4) * stride
                kps = outs[idx + fmc * 2].reshape(-1, 10) * stride
                fh, fw = inp_h // stride, inp_w // stride
                anchors = np.stack(np.mgrid[:fh, :fw][::-1], axis=-1).astype(np.float32) * stride
                centers = np.repeat(anchors.reshape(-1, 2), max(1, len(scores) // (fh * fw)), axis=0)[: len(scores)]
                keep = np.where(scores >= score_threshold)[0]
                for k in keep:
                    cx, cy = centers[k]
                    x1 = (cx - bboxes[k, 0]) / scale
                    y1 = (cy - bboxes[k, 1]) / scale
                    x2 = (cx + bboxes[k, 2]) / scale
                    y2 = (cy + bboxes[k, 3]) / scale
                    lm = [(float((cx + kps[k, j * 2]) / scale), float((cy + kps[k, j * 2 + 1]) / scale)) for j in range(5)]
                    dets.append(FaceDetection(box=(float(x1), float(y1), float(x2), float(y2)), score=float(scores[k]), landmarks=lm))
            dets.sort(key=lambda d: d.score, reverse=True)
            return dets[:12]
        except Exception as exc:
            log.debug("SCRFD detect failed: %s", exc)
            return []

    def extract_embedding(self, image_bgr: np.ndarray, detection: FaceDetection) -> Optional[np.ndarray]:
        if self._rec_sess is None or image_bgr is None or image_bgr.size == 0:
            return None
        try:
            # Similarity transform alignment to standard 112x112 ArcFace template
            dst = np.array(
                [
                    [38.2946, 51.6963],
                    [73.5318, 51.5014],
                    [56.0252, 71.7366],
                    [41.5493, 92.3655],
                    [70.7299, 92.2041],
                ],
                dtype=np.float32,
            )
            src = np.array(detection.landmarks[:5], dtype=np.float32)
            if len(src) == 5:
                m, _ = cv2.estimateAffinePartial2D(src, dst, method=cv2.LMEDS)
                crop = cv2.warpAffine(image_bgr, m, (112, 112), borderValue=0) if m is not None else None
            else:
                crop = None
            if crop is None:
                x1, y1, x2, y2 = [max(0, int(v)) for v in detection.box]
                crop = cv2.resize(image_bgr[y1:y2, x1:x2], (112, 112))
            blob = cv2.dnn.blobFromImage(crop, 1.0 / 127.5, (112, 112), (127.5, 127.5, 127.5), swapRB=True)
            in_name = self._rec_sess.get_inputs()[0].name
            with self._lock:
                feat = self._rec_sess.run(None, {in_name: blob})[0]
            return l2_normalize(feat)
        except Exception as exc:
            log.debug("ArcFace extract failed: %s", exc)
            return None


def create_face_engine() -> BaseFaceEngine:
    """Instantiate configured facial backend, falling back safely to YuNet+SFace."""
    backend = os.environ.get("UEFLUX_FACE_BACKEND", "yunet_sface").strip().lower()
    if backend in ("scrfd", "scrfd_arcface", "arcface"):
        scrfd = SCRFDArcFaceEngine()
        if scrfd.available:
            log.info("Face engine active: SCRFD + ArcFace (ONNXRuntime)")
            return scrfd
        log.warning("Requested SCRFD+ArcFace backend is not ready; using YuNet+SFace fallback.")
    yunet = YuNetSFaceEngine()
    return yunet

