"""Objective facial quality assessment and near-duplicate frame filtering.

Evaluates each candidate face crop before it can be stored as a biometric sample or
used in multi-frame identity validation:
- Sharpness / motion blur (Laplacian variance + Sobel gradient energy)
- Minimum face resolution (width/height in pixels)
- Illumination and contrast (mean luma, std luma, clipped highlights/shadows)
- Head orientation (yaw, pitch, roll derived from 5 facial landmarks)
- Occlusion & visible face ratio (frame clipping, overlapping person boxes, zone contrast)
- Detector confidence score
- Perceptual similarity & pose-diversity filter so near-identical frames are skipped
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Iterable, List, Optional, Sequence, Tuple

import cv2
import numpy as np


@dataclass
class FaceQualityConfig:
    min_detection_score: float = 0.72
    min_width_px: int = 32
    min_height_px: int = 36
    min_laplacian_var: float = 28.0
    min_brightness: float = 42.0
    max_brightness: float = 220.0
    min_contrast: float = 22.0
    max_abs_yaw_deg: float = 28.0
    max_abs_pitch_deg: float = 22.0
    max_abs_roll_deg: float = 20.0
    max_occlusion_score: float = 0.35
    min_visibility_ratio: float = 0.70
    min_quality_score: float = 0.58
    duplicate_cosine_threshold: float = 0.985
    min_sample_interval_s: float = 1.2
    min_pose_gain_deg: float = 7.0
    min_quality_gain: float = 0.08


@dataclass
class FaceQualityResult:
    accepted: bool
    status: str  # VALIDATED | REJECTED | CAPTURED
    quality_score: float
    detection_score: float
    sharpness: float
    resolution_w: int
    resolution_h: int
    brightness: float
    contrast: float
    head_yaw: float
    head_pitch: float
    head_roll: float
    occlusion_score: float
    visibility_ratio: float
    rejection_reasons: List[str] = field(default_factory=list)
    visual_signature: Optional[np.ndarray] = None

    def to_payload(self) -> dict:
        return {
            "accepted": self.accepted,
            "status": self.status,
            "qualityScore": round(float(self.quality_score), 4),
            "detectionScore": round(float(self.detection_score), 4),
            "sharpness": round(float(self.sharpness), 3),
            "resolutionW": int(self.resolution_w),
            "resolutionH": int(self.resolution_h),
            "brightness": round(float(self.brightness), 2),
            "contrast": round(float(self.contrast), 2),
            "headYaw": round(float(self.head_yaw), 2),
            "headPitch": round(float(self.head_pitch), 2),
            "headRoll": round(float(self.head_roll), 2),
            "occlusionScore": round(float(self.occlusion_score), 4),
            "visibilityRatio": round(float(self.visibility_ratio), 4),
            "rejectionReasons": list(self.rejection_reasons),
        }


def compute_visual_signature(face_bgr: np.ndarray) -> np.ndarray:
    """Compact normalized 16x16 grayscale vector used solely to suppress identical frames."""
    if face_bgr is None or face_bgr.size == 0:
        return np.zeros(256, dtype=np.float32)
    gray = cv2.cvtColor(face_bgr, cv2.COLOR_BGR2GRAY) if face_bgr.ndim == 3 else face_bgr
    small = cv2.resize(gray, (16, 16), interpolation=cv2.INTER_AREA).astype(np.float32).reshape(-1)
    small -= float(small.mean())
    norm = float(np.linalg.norm(small))
    if norm > 1e-6:
        small /= norm
    return small


def estimate_head_pose_from_landmarks(
    landmarks: Optional[Sequence[Tuple[float, float]]],
    face_box: Tuple[float, float, float, float],
) -> Tuple[float, float, float, bool]:
    """Estimate (yaw_deg, pitch_deg, roll_deg, geometry_ok) from 5 landmarks.

    Expected landmark order (YuNet / SCRFD standard):
    0: right_eye, 1: left_eye, 2: nose_tip, 3: mouth_right, 4: mouth_left.
    """
    if not landmarks or len(landmarks) < 5:
        return 0.0, 0.0, 0.0, True

    re = np.array(landmarks[0], dtype=np.float32)
    le = np.array(landmarks[1], dtype=np.float32)
    nose = np.array(landmarks[2], dtype=np.float32)
    rm = np.array(landmarks[3], dtype=np.float32)
    lm = np.array(landmarks[4], dtype=np.float32)

    eye_mid = 0.5 * (re + le)
    mouth_mid = 0.5 * (rm + lm)
    eye_dx = float(le[0] - re[0])
    eye_dy = float(le[1] - re[1])
    eye_dist = math.hypot(eye_dx, eye_dy)
    face_h = max(1.0, float(face_box[3] - face_box[1]))

    # Geometry sanity: eyes spaced enough, eyes above mouth, nose between eyes and mouth
    mouth_eye_dy = float(mouth_mid[1] - eye_mid[1])
    geometry_ok = (
        eye_dist >= max(6.0, 0.14 * float(face_box[2] - face_box[0]))
        and mouth_eye_dy >= 0.16 * face_h
        and (eye_mid[1] - 0.1 * face_h) <= nose[1] <= (mouth_mid[1] + 0.08 * face_h)
    )

    roll_deg = math.degrees(math.atan2(eye_dy, max(1e-3, abs(eye_dx)))) if abs(eye_dx) > 1e-3 else 45.0

    # Symmetry index for yaw (-1..+1 -> ~ -45..+45 deg)
    half_eye = max(3.0, 0.5 * eye_dist)
    nose_offset_ratio = float(nose[0] - eye_mid[0]) / half_eye
    yaw_deg = float(np.clip(nose_offset_ratio * 32.0, -65.0, 65.0))

    # Vertical ratio for pitch: nominal nose ~ 0.45 down from eyes to mouth
    nose_vert_ratio = float(nose[1] - eye_mid[1]) / max(4.0, mouth_eye_dy)
    pitch_deg = float(np.clip((nose_vert_ratio - 0.48) * 55.0, -55.0, 55.0))

    return yaw_deg, pitch_deg, roll_deg, geometry_ok


def _box_intersection_area(a: Tuple[float, float, float, float], b: Tuple[float, float, float, float]) -> float:
    x1 = max(a[0], b[0])
    y1 = max(a[1], b[1])
    x2 = min(a[2], b[2])
    y2 = min(a[3], b[3])
    if x2 <= x1 or y2 <= y1:
        return 0.0
    return float((x2 - x1) * (y2 - y1))


def assess_face_quality(
    frame_bgr: np.ndarray,
    face_box: Tuple[float, float, float, float],
    detection_score: float,
    landmarks: Optional[Sequence[Tuple[float, float]]] = None,
    other_person_boxes: Optional[Iterable[Tuple[float, float, float, float]]] = None,
    config: Optional[FaceQualityConfig] = None,
) -> FaceQualityResult:
    """Evaluate all objective facial quality criteria on a candidate face region."""
    cfg = config or FaceQualityConfig()
    reasons: List[str] = []

    if frame_bgr is None or frame_bgr.size == 0:
        return FaceQualityResult(
            accepted=False,
            status="REJECTED",
            quality_score=0.0,
            detection_score=float(detection_score),
            sharpness=0.0,
            resolution_w=0,
            resolution_h=0,
            brightness=0.0,
            contrast=0.0,
            head_yaw=0.0,
            head_pitch=0.0,
            head_roll=0.0,
            occlusion_score=1.0,
            visibility_ratio=0.0,
            rejection_reasons=["empty_frame"],
        )

    fh_img, fw_img = frame_bgr.shape[:2]
    fx1, fy1, fx2, fy2 = [float(v) for v in face_box]
    raw_w = max(0.0, fx2 - fx1)
    raw_h = max(0.0, fy2 - fy1)
    cx1 = max(0, int(round(fx1)))
    cy1 = max(0, int(round(fy1)))
    cx2 = min(fw_img, int(round(fx2)))
    cy2 = min(fh_img, int(round(fy2)))
    rw = max(0, cx2 - cx1)
    rh = max(0, cy2 - cy1)

    if rw < 4 or rh < 4:
        return FaceQualityResult(
            accepted=False,
            status="REJECTED",
            quality_score=0.0,
            detection_score=float(detection_score),
            sharpness=0.0,
            resolution_w=rw,
            resolution_h=rh,
            brightness=0.0,
            contrast=0.0,
            head_yaw=0.0,
            head_pitch=0.0,
            head_roll=0.0,
            occlusion_score=1.0,
            visibility_ratio=0.0,
            rejection_reasons=["invalid_face_crop"],
        )

    crop = frame_bgr[cy1:cy2, cx1:cx2]
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop

    # 1. Detector confidence
    if float(detection_score) < cfg.min_detection_score:
        reasons.append("low_detection_confidence")

    # 2. Minimum resolution
    if rw < cfg.min_width_px or rh < cfg.min_height_px:
        reasons.append("low_resolution")

    # 3. Sharpness (normalize crop size slightly for consistent Laplacian scale invariance)
    norm_gray = cv2.resize(gray, (96, 112), interpolation=cv2.INTER_AREA) if (rw < 64 or rh < 64) else gray
    lap_var = float(cv2.Laplacian(norm_gray, cv2.CV_64F).var())
    gx = cv2.Sobel(norm_gray, cv2.CV_64F, 1, 0, ksize=3)
    gy = cv2.Sobel(norm_gray, cv2.CV_64F, 0, 1, ksize=3)
    grad_energy = float(np.mean(np.hypot(gx, gy)))
    effective_sharpness = 0.75 * lap_var + 0.25 * (grad_energy * 2.2)
    if effective_sharpness < cfg.min_laplacian_var:
        reasons.append("blurry_face")

    # 4. Illumination & contrast
    brightness = float(gray.mean())
    contrast = float(gray.std())
    clipped_ratio = float(np.mean((gray <= 10) | (gray >= 246)))
    if brightness < cfg.min_brightness:
        reasons.append("too_dark")
    elif brightness > cfg.max_brightness:
        reasons.append("overexposed")
    if contrast < cfg.min_contrast:
        reasons.append("low_contrast")
    if clipped_ratio > 0.40:
        reasons.append("lighting_clipping")

    # 5. Head orientation
    yaw_deg, pitch_deg, roll_deg, geom_ok = estimate_head_pose_from_landmarks(
        landmarks, (fx1, fy1, fx2, fy2)
    )
    if not geom_ok:
        reasons.append("invalid_landmark_geometry")
    if abs(yaw_deg) > cfg.max_abs_yaw_deg:
        reasons.append("excessive_yaw")
    if abs(pitch_deg) > cfg.max_abs_pitch_deg:
        reasons.append("excessive_pitch")
    if abs(roll_deg) > cfg.max_abs_roll_deg:
        reasons.append("excessive_roll")

    # 6. Occlusion & visibility ratio
    raw_area = max(1.0, raw_w * raw_h)
    inside_area = float(rw * rh)
    frame_vis = min(1.0, inside_area / raw_area)

    # Overlap with other people in frame
    crowd_occ = 0.0
    if other_person_boxes:
        face_tuple = (float(cx1), float(cy1), float(cx2), float(cy2))
        for pb in other_person_boxes:
            inter = _box_intersection_area(face_tuple, pb)
            if inter > 0:
                crowd_occ = max(crowd_occ, min(1.0, inter / max(1.0, inside_area)))

    # Regional variance deficit (e.g. thick object / mask / hair uniformly covering a face band)
    h_g, _ = norm_gray.shape[:2]
    upper = norm_gray[: max(1, h_g // 3), :]
    middle = norm_gray[max(1, h_g // 3) : max(2, (2 * h_g) // 3), :]
    lower = norm_gray[max(2, (2 * h_g) // 3) :, :]
    zone_stds = [float(upper.std()), float(middle.std()), float(lower.std())]
    min_zone_std = min(zone_stds)
    max_zone_std = max(zone_stds)
    zone_occlusion = 0.0
    if max_zone_std > 12.0 and min_zone_std < max(6.0, 0.24 * max_zone_std):
        zone_occlusion = min(0.75, 1.0 - (min_zone_std / max(12.0, 0.55 * max_zone_std)))

    occlusion_score = float(min(1.0, max(1.0 - frame_vis, crowd_occ, zone_occlusion)))
    visibility_ratio = float(max(0.0, min(1.0, frame_vis * (1.0 - 0.85 * max(crowd_occ, zone_occlusion)))))

    if occlusion_score > cfg.max_occlusion_score or visibility_ratio < cfg.min_visibility_ratio:
        reasons.append("face_occluded")

    # Composite quality score in [0, 1]
    s_det = float(np.clip((detection_score - 0.45) / 0.50, 0.0, 1.0))
    s_res = float(np.clip(min(rw / 80.0, rh / 88.0), 0.0, 1.0))
    s_sharp = float(np.clip((effective_sharpness - 12.0) / 110.0, 0.0, 1.0))
    s_light = float(
        np.clip(1.0 - abs(brightness - 128.0) / 110.0, 0.0, 1.0)
        * np.clip(contrast / 42.0, 0.0, 1.0)
    )
    s_pose = float(
        np.clip(1.0 - max(abs(yaw_deg) / 42.0, abs(pitch_deg) / 36.0, abs(roll_deg) / 30.0), 0.0, 1.0)
    )
    s_vis = float(np.clip(visibility_ratio * (1.0 - occlusion_score), 0.0, 1.0))

    quality_score = float(
        0.22 * s_det
        + 0.16 * s_res
        + 0.24 * s_sharp
        + 0.12 * s_light
        + 0.14 * s_pose
        + 0.12 * s_vis
    )

    if quality_score < cfg.min_quality_score and "below_composite_quality" not in reasons:
        reasons.append("below_composite_quality")

    hard_fail_reasons = {
        "low_detection_confidence",
        "low_resolution",
        "blurry_face",
        "too_dark",
        "overexposed",
        "low_contrast",
        "lighting_clipping",
        "invalid_landmark_geometry",
        "excessive_yaw",
        "excessive_pitch",
        "excessive_roll",
        "face_occluded",
        "below_composite_quality",
    }
    accepted = not any(r in hard_fail_reasons for r in reasons)
    status = "VALIDATED" if accepted else "REJECTED"

    return FaceQualityResult(
        accepted=accepted,
        status=status,
        quality_score=quality_score,
        detection_score=float(detection_score),
        sharpness=effective_sharpness,
        resolution_w=rw,
        resolution_h=rh,
        brightness=brightness,
        contrast=contrast,
        head_yaw=yaw_deg,
        head_pitch=pitch_deg,
        head_roll=roll_deg,
        occlusion_score=occlusion_score,
        visibility_ratio=visibility_ratio,
        rejection_reasons=reasons,
        visual_signature=compute_visual_signature(crop),
    )


def is_informative_sample(
    candidate: FaceQualityResult,
    previous_samples: Sequence[dict],
    now_ts: float,
    config: Optional[FaceQualityConfig] = None,
) -> Tuple[bool, str]:
    """Return True if this validated sample adds meaningful new evidence instead of duplicating frames."""
    cfg = config or FaceQualityConfig()
    if not candidate.accepted:
        return False, "quality_rejected"
    if not previous_samples:
        return True, "first_validated_sample"

    last = previous_samples[-1]
    dt = now_ts - float(last.get("captured_at", 0.0))
    if dt < cfg.min_sample_interval_s:
        # Still allow if quality is markedly higher or camera switched
        if candidate.quality_score - float(last.get("quality_score", 0.0)) < cfg.min_quality_gain * 1.5:
            return False, "too_soon_after_last_sample"

    # Check visual + pose diversity against recent stored samples
    sig = candidate.visual_signature
    best_sim = 0.0
    max_pose_delta = 0.0
    for prev in previous_samples[-4:]:
        psig = prev.get("visual_signature")
        if sig is not None and psig is not None:
            sim = float(np.dot(sig, psig))
            best_sim = max(best_sim, sim)
        pose_delta = max(
            abs(candidate.head_yaw - float(prev.get("head_yaw", 0.0))),
            abs(candidate.head_pitch - float(prev.get("head_pitch", 0.0))),
        )
        max_pose_delta = max(max_pose_delta, pose_delta)

    prev_best_q = max(float(p.get("quality_score", 0.0)) for p in previous_samples)
    if (
        best_sim >= cfg.duplicate_cosine_threshold
        and max_pose_delta < cfg.min_pose_gain_deg
        and (candidate.quality_score - prev_best_q) < cfg.min_quality_gain
    ):
        return False, "near_identical_frame"

    return True, "informative_evidence"

