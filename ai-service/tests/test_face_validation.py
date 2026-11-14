"""Comprehensive automated suite covering all 10 mandatory facial validation scenarios."""

from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np

from app.vision.face_engine import BaseFaceEngine, FaceDetection, YuNetSFaceEngine, l2_normalize
from app.vision.face_quality import FaceQualityConfig, assess_face_quality, is_informative_sample
from app.vision.face_validation import (
    AuthorizedIdentity,
    TrackFaceAccumulator,
    ValidationPolicy,
)
from app.vision.face_worker import AsyncFaceProcessor, FaceTask
from app.vision.global_tracking import GlobalTracker


def _rng_unit_vec(seed: int, dim: int = 128) -> np.ndarray:
    rng = np.random.default_rng(seed)
    v = rng.normal(0.0, 1.0, size=dim).astype(np.float32)
    return l2_normalize(v)  # type: ignore[return-value]


def _make_sharp_face_image(
    width: int = 160, height: int = 180, brightness: int = 135, variant: int = 0
) -> np.ndarray:
    """Create a structured, high-contrast synthetic grayscale/BGR face-like pattern."""
    img = np.full((height, width, 3), brightness, dtype=np.uint8)
    # Add fine skin texture and directional lighting variation across variants so multi-frame tests are distinct
    yy, xx = np.mgrid[0:height, 0:width]
    phase = (variant % 6) * 0.9
    ramp = ((xx / max(1, width - 1)) - 0.5) * (variant % 4) * 28.0
    if variant % 2 == 1:
        ramp = -ramp
    vramp = ((yy / max(1, height - 1)) - 0.5) * ((variant // 2) % 3) * 22.0
    texture = ((np.sin(xx * 0.45 + phase) + np.cos(yy * 0.45 - phase)) * 18 + ramp + vramp).astype(np.int16)
    img = np.clip(img.astype(np.int16) + texture[..., None], 15, 245).astype(np.uint8)
    # Facial oval with slight natural head shift per variant
    dx = ((variant % 5) - 2) * 3 if variant > 0 else 0
    dy = (((variant + 1) % 3) - 1) * 2 if variant > 0 else 0
    cx = width // 2 + dx
    cy = height // 2 + dy
    cv2.ellipse(img, (cx, cy), (width // 3, int(height * 0.4)), 0, 0, 360, (170, 155, 145), -1)
    # Sharp texture eyebrows, eyes, nose bridge, mouth across all 3 vertical zones
    ey = int(height * 0.36) + dy
    cv2.rectangle(img, (int(width * 0.25) + dx, ey - 10), (int(width * 0.43) + dx, ey - 5), (30, 30, 30), -1)
    cv2.rectangle(img, (int(width * 0.57) + dx, ey - 10), (int(width * 0.75) + dx, ey - 5), (30, 30, 30), -1)
    cv2.circle(img, (int(width * 0.35) + dx, ey), 6, (20, 20, 20), -1)
    cv2.circle(img, (int(width * 0.65) + dx, ey), 6, (20, 20, 20), -1)
    cv2.circle(img, (int(width * 0.35) + dx, ey), 2, (240, 240, 240), -1)
    cv2.circle(img, (int(width * 0.65) + dx, ey), 2, (240, 240, 240), -1)
    cv2.line(img, (cx, int(height * 0.38) + dy), (cx, int(height * 0.58) + dy), (55, 45, 40), 2)
    cv2.line(img, (int(width * 0.42) + dx, int(height * 0.58) + dy), (int(width * 0.58) + dx, int(height * 0.58) + dy), (40, 35, 35), 2)
    cv2.rectangle(img, (int(width * 0.34) + dx, int(height * 0.72) + dy), (int(width * 0.66) + dx, int(height * 0.79) + dy), (40, 25, 35), -1)
    cv2.line(img, (int(width * 0.35) + dx, int(height * 0.75) + dy), (int(width * 0.65) + dx, int(height * 0.75) + dy), (225, 225, 225), 1)
    return img


def _frontal_landmarks(x1: float, y1: float, w: float, h: float) -> List[Tuple[float, float]]:
    return [
        (x1 + 0.34 * w, y1 + 0.36 * h),
        (x1 + 0.66 * w, y1 + 0.36 * h),
        (x1 + 0.50 * w, y1 + 0.56 * h),
        (x1 + 0.36 * w, y1 + 0.76 * h),
        (x1 + 0.64 * w, y1 + 0.76 * h),
    ]


class MockPixelTagFaceEngine(BaseFaceEngine):
    """Deterministic engine reading embedded person/noise ID from top-left pixel tag when testing."""

    backend_name = "mock_calibrated"
    detector_model = "mock_det"
    recognizer_model = "mock_rec"
    license_info = "Test fixture"
    embedding_dim = 128

    def __init__(self, identity_vectors: Optional[Dict[int, np.ndarray]] = None) -> None:
        self._available = True
        self.identity_vectors = identity_vectors or {}
        self.det_score_override: Optional[float] = None
        self.landmarks_override: Optional[List[Tuple[float, float]]] = None
        self.simulate_work_ms: float = 0.0

    @property
    def available(self) -> bool:
        return self._available

    def detect(self, image_bgr: np.ndarray, score_threshold: float = 0.50) -> List[FaceDetection]:
        if image_bgr is None or image_bgr.size == 0:
            return []
        if self.simulate_work_ms > 0:
            time.sleep(self.simulate_work_ms / 1000.0)
        h, w = image_bgr.shape[:2]
        score = self.det_score_override if self.det_score_override is not None else 0.94
        if score < score_threshold:
            return []
        box = (float(w * 0.12), float(h * 0.10), float(w * 0.88), float(h * 0.90))
        bw, bh = box[2] - box[0], box[3] - box[1]
        lms = self.landmarks_override or _frontal_landmarks(box[0], box[1], bw, bh)
        return [FaceDetection(box=box, score=score, landmarks=lms)]

    def extract_embedding(self, image_bgr: np.ndarray, detection: FaceDetection) -> Optional[np.ndarray]:
        if image_bgr is None or image_bgr.size == 0:
            return None
        # Pixel header encodes (person_id_low, person_id_high, jitter_seed) in bottom-right 2 pixels
        b = int(image_bgr[-1, -1, 0])
        g = int(image_bgr[-1, -1, 1])
        jitter_idx = int(image_bgr[-1, -1, 2])
        pid = b + g * 256
        base = self.identity_vectors.get(pid)
        if base is None:
            base = _rng_unit_vec(1000 + pid)
        if jitter_idx > 0:
            noise = _rng_unit_vec(90000 + pid * 100 + jitter_idx) * 0.12
            return l2_normalize(base + noise)
        return base.copy()


def _tag_crop(img: np.ndarray, person_id: int, jitter_idx: int = 0) -> np.ndarray:
    tagged = img.copy()
    tagged[-1, -1, 0] = person_id % 256
    tagged[-1, -1, 1] = (person_id // 256) % 256
    tagged[-1, -1, 2] = jitter_idx % 256
    return tagged


class MandatoryFaceValidationTests(unittest.TestCase):
    def test_00_real_yunet_sface_models_loaded_and_ready(self):
        engine = YuNetSFaceEngine()
        self.assertTrue(engine.available, "YuNet & SFace ONNX models must exist in ai-service/models")
        meta = engine.metadata()
        self.assertEqual(meta["backend"], "yunet_sface")
        self.assertEqual(meta["embeddingDim"], 128)

    def test_01_same_person_across_two_cameras_and_7cam_routes(self):
        # 7-camera setup with zones even when direct route cam-porta-1->cam-porta-5 wasn't listed in UEFLUX_ROUTES
        tracker = GlobalTracker(
            routes={("cam-porta-1", "cam-porta-2"): (1, 120)},
            zones={"cam-porta-1": "hall", "cam-porta-5": "audit"},
            allow_unlisted_routes=True,
        )
        alice_body = _rng_unit_vec(10, 1024)
        alice_face = _rng_unit_vec(100, 128)

        gid1 = tracker.observe("cam-porta-1", 1, alice_body, at=10.0, face_vector=alice_face, has_face=True)
        # Second validated frame builds stronger multi-frame face set
        alice_face_2 = l2_normalize(alice_face + 0.08 * _rng_unit_vec(101, 128))
        tracker.observe("cam-porta-1", 1, alice_body, at=12.0, face_vector=alice_face_2, has_face=True)

        self.assertTrue(tracker.passage(gid1, "cam-porta-1", "ENTRY", at=13.0))

        # Reappears in cam-porta-5 at t=22s
        gid5 = tracker.observe("cam-porta-5", 7, alice_body, at=22.0, face_vector=alice_face_2, has_face=True)
        self.assertEqual(gid1, gid5)
        # Passing again within duplicate window does not double-count entry
        self.assertFalse(tracker.passage(gid5, "cam-porta-5", "ENTRY", at=23.0))
        self.assertEqual(tracker.snapshot()["session_entries"], 1)

    def test_02_two_similar_people_simultaneously_never_merge_on_same_camera(self):
        tracker = GlobalTracker(allow_unlisted_routes=True)
        shared_shirt_body = _rng_unit_vec(22, 1024)
        face_twin_a = _rng_unit_vec(201, 128)
        face_twin_b = l2_normalize(-face_twin_a)  # clearly distinct facial vector even with identical body vector

        tracker.set_visible("cam-porta-1", {1, 2})
        gid_a = tracker.observe("cam-porta-1", 1, shared_shirt_body, at=50.0, face_vector=face_twin_a, has_face=True)
        gid_b = tracker.observe("cam-porta-1", 2, shared_shirt_body, at=50.1, face_vector=face_twin_b, has_face=True)

        self.assertIsNotNone(gid_a)
        self.assertIsNotNone(gid_b)
        self.assertNotEqual(gid_a, gid_b)

        # Even after Person B vanishes briefly and reappears solo in camera, Person A's face must NEVER merge onto B!
        tracker.set_visible("cam-porta-1", {3})
        gid_b_again = tracker.observe("cam-porta-1", 3, shared_shirt_body, at=55.0, face_vector=face_twin_b, has_face=True)
        self.assertEqual(gid_b_again, gid_b)
        self.assertNotEqual(gid_b_again, gid_a)

    def test_03_partially_occluded_face_rejected_for_biometrics_tracking_intact(self):
        crop = _make_sharp_face_image()
        # Simulate another person overlapping 60% of the face region
        q = assess_face_quality(
            crop,
            (20.0, 20.0, 140.0, 160.0),
            detection_score=0.92,
            landmarks=_frontal_landmarks(20.0, 20.0, 120.0, 140.0),
            other_person_boxes=[(15.0, 15.0, 125.0, 165.0)],
        )
        self.assertFalse(q.accepted)
        self.assertIn("face_occluded", q.rejection_reasons)

        # Also check AsyncFaceProcessor rejects occluded sample while keeping track passage flow intact
        engine = MockPixelTagFaceEngine({1: _rng_unit_vec(1, 128)})
        worker = AsyncFaceProcessor(engine=engine, start_thread=False)
        res = worker.process_task(
            FaceTask(
                track_key="P-TEST-0001",
                camera_id="cam-porta-1",
                tracker_id=9,
                person_crop_bgr=_tag_crop(crop, 1),
                crop_origin=(0, 0),
                other_person_boxes_local=[(0.0, 0.0, 145.0, 175.0)],
                captured_at=100.0,
            )
        )
        self.assertIsNotNone(res)
        self.assertFalse(res.outcome.state == "CONFIRMED_IDENTITY")
        self.assertNotEqual(res.sample_status, "VALIDATED")

    def test_04_blurry_face_rejected(self):
        sharp = _make_sharp_face_image()
        blurred = cv2.GaussianBlur(sharp, (19, 19), 6.0)
        q = assess_face_quality(
            blurred,
            (18.0, 18.0, 140.0, 162.0),
            detection_score=0.90,
            landmarks=_frontal_landmarks(18.0, 18.0, 122.0, 144.0),
        )
        self.assertFalse(q.accepted)
        self.assertIn("blurry_face", q.rejection_reasons)

    def test_05_person_returns_to_same_venue(self):
        vec_ref = _rng_unit_vec(501, 128)
        engine = MockPixelTagFaceEngine({5: vec_ref})
        gallery = [
            AuthorizedIdentity(
                person_id="usr_registered_5",
                tracking_global_id="P-REG-0005",
                display_code="P-REG-0005",
                full_name="Carlos Autorizado",
                legal_basis="CONSENT",
                authorized=True,
                embeddings=[vec_ref],
            )
        ]
        # Test both policy modes: strict privacy (requires human confirmation -> PROBABLE_MATCH) and auto-authorized
        policy_strict = ValidationPolicy(allow_auto_nominal_id=False, min_confirm_frames=3, min_confirm_span_s=1.5)
        worker = AsyncFaceProcessor(engine=engine, policy=policy_strict, min_track_interval_s=0.1, start_thread=False)
        worker.update_authorized_gallery(gallery)

        # Capture 3 quality frames over 2.6 seconds with distinct natural frame variation
        for idx, t in enumerate([10.0, 11.4, 12.8]):
            frame_img = _make_sharp_face_image(brightness=130 + idx * 6, variant=idx)
            res = worker.process_task(
                FaceTask(
                    track_key="P-RETURN-0001",
                    camera_id="cam-porta-1",
                    tracker_id=12,
                    person_crop_bgr=_tag_crop(frame_img, 5, jitter_idx=idx + 1),
                    crop_origin=(0, 0),
                    captured_at=t,
                )
            )
            self.assertIsNotNone(res)

        out = worker.get_outcome("P-RETURN-0001")
        self.assertIsNotNone(out)
        self.assertEqual(out.frames_evaluated, 3)
        self.assertEqual(out.state, "PROBABLE_MATCH")
        self.assertEqual(out.candidate.person_id, "usr_registered_5")

        # When policy explicitly authorizes auto nominal matching for pre-consented entries
        policy_auto = ValidationPolicy(allow_auto_nominal_id=True, min_confirm_frames=3, min_confirm_span_s=1.5)
        worker.set_policy(policy_auto)
        res4 = worker.process_task(
            FaceTask(
                track_key="P-RETURN-0001",
                camera_id="cam-porta-1",
                tracker_id=12,
                person_crop_bgr=_tag_crop(_make_sharp_face_image(brightness=136, variant=3), 5, jitter_idx=4),
                crop_origin=(0, 0),
                captured_at=14.4,
            )
        )
        self.assertEqual(res4.outcome.state, "CONFIRMED_IDENTITY")

        # Also verify passage counting registers visit #1 and visit #2 upon return after duplicate_window
        tracker = GlobalTracker(duplicate_window_seconds=10)
        b_vec = _rng_unit_vec(5010, 1024)
        gid = tracker.observe("cam-porta-1", 12, b_vec, at=10.0, face_vector=vec_ref, has_face=True)
        self.assertTrue(tracker.passage(gid, "cam-porta-1", "ENTRY", at=12.0))
        self.assertTrue(tracker.passage(gid, "cam-porta-1", "EXIT", at=25.0))
        # Returns at t=45s
        gid_ret = tracker.observe("cam-porta-1", 44, b_vec, at=45.0, face_vector=vec_ref, has_face=True)
        self.assertEqual(gid_ret, gid)
        self.assertTrue(tracker.passage(gid_ret, "cam-porta-1", "ENTRY", at=46.0))
        self.assertEqual(tracker.snapshot()["session_entries"], 2)

    def test_06_ambiguous_face_match_and_divergent_track_never_confirm(self):
        v_base = _rng_unit_vec(600, 128)
        v_cand_a = l2_normalize(v_base + 0.08 * _rng_unit_vec(601, 128))
        v_cand_b = l2_normalize(v_base + 0.09 * _rng_unit_vec(602, 128))

        gallery = [
            AuthorizedIdentity("pA", "P-00A", "Pessoa A", "CONSENT", True, [v_cand_a]),
            AuthorizedIdentity("pB", "P-00B", "Pessoa B", "CONSENT", True, [v_cand_b]),
        ]
        pol = ValidationPolicy(allow_auto_nominal_id=True, ambiguity_margin=0.05, min_confirm_frames=3, min_confirm_span_s=1.0)
        acc = TrackFaceAccumulator("P-AMB-1")
        q = assess_face_quality(
            _make_sharp_face_image(),
            (18.0, 18.0, 140.0, 162.0),
            0.95,
            _frontal_landmarks(18.0, 18.0, 122.0, 144.0),
        )
        self.assertTrue(q.accepted)
        acc.add_validated_sample(q, v_base, "cam-porta-1", 1.0)
        acc.add_validated_sample(q, v_base, "cam-porta-1", 2.5)
        acc.add_validated_sample(q, v_base, "cam-porta-1", 4.0)

        out = acc.evaluate(gallery, pol)
        self.assertTrue(out.ambiguous)
        self.assertNotEqual(out.state, "CONFIRMED_IDENTITY")
        self.assertEqual(out.state, "PROBABLE_MATCH")
        self.assertIsNotNone(out.runner_up)

        # Also test intra-track divergence (frame 3 belongs to an impostor)
        acc_div = TrackFaceAccumulator("P-DIV-1")
        acc_div.add_validated_sample(q, v_cand_a, "cam-porta-1", 1.0)
        acc_div.add_validated_sample(q, v_cand_a, "cam-porta-1", 2.5)
        acc_div.add_validated_sample(q, _rng_unit_vec(9999, 128), "cam-porta-1", 4.0)
        out_div = acc_div.evaluate([gallery[0]], pol)
        self.assertTrue(out_div.divergent)
        self.assertNotEqual(out_div.state, "CONFIRMED_IDENTITY")

    def test_07_temporary_track_loss_recovers_identity(self):
        tracker = GlobalTracker(allow_unlisted_routes=True)
        body = _rng_unit_vec(71, 1024)
        face = _rng_unit_vec(72, 128)
        tracker.set_visible("cam-porta-2", {5})
        gid1 = tracker.observe("cam-porta-2", 5, body, at=100.0, position=(0.50, 0.60), face_vector=face, has_face=True)
        # Track disappears briefly for 3 seconds, then returns with track ID 19
        tracker.set_visible("cam-porta-2", set())
        gid2 = tracker.observe("cam-porta-2", 19, body, at=103.0, position=(0.53, 0.61), face_vector=face, has_face=True)
        self.assertEqual(gid1, gid2)

    def test_08_rtsp_disconnect_and_reconnect_prevents_stale_track_binding(self):
        tracker = GlobalTracker(allow_unlisted_routes=True)
        bob_body = _rng_unit_vec(801, 1024)
        bob_face = _rng_unit_vec(802, 128)
        eve_body = _rng_unit_vec(803, 1024)
        eve_face = _rng_unit_vec(804, 128)

        gid_bob = tracker.observe("cam-porta-3", 1, bob_body, at=200.0, face_vector=bob_face, has_face=True)
        # Camera stream drops and restarts ByteTrack (which starts again from tracker_id=1)
        tracker.release_camera("cam-porta-3")
        self.assertIsNone(tracker.identity("cam-porta-3", 1))

        # Eve walks in as fresh tracker_id=1 on cam-porta-3: must get new ID, NOT Bob's ID!
        gid_eve = tracker.observe("cam-porta-3", 1, eve_body, at=210.0, face_vector=eve_face, has_face=True)
        self.assertNotEqual(gid_bob, gid_eve)

        # Bob later appears as tracker_id=2 on cam-porta-3: recovers Bob's ID safely!
        gid_bob_again = tracker.observe("cam-porta-3", 2, bob_body, at=215.0, face_vector=bob_face, has_face=True)
        self.assertEqual(gid_bob_again, gid_bob)

    def test_09_low_quality_and_near_identical_frames_rejected(self):
        cfg = FaceQualityConfig()
        sharp = _make_sharp_face_image()

        # Too dark
        dark = np.clip(sharp.astype(np.float32) * 0.15, 0, 255).astype(np.uint8)
        q_dark = assess_face_quality(dark, (18, 18, 140, 162), 0.95, _frontal_landmarks(18, 18, 122, 144), config=cfg)
        self.assertFalse(q_dark.accepted)
        self.assertIn("too_dark", q_dark.rejection_reasons)

        # Too low resolution
        tiny = cv2.resize(sharp, (24, 26))
        q_tiny = assess_face_quality(tiny, (2, 2, 22, 24), 0.95, _frontal_landmarks(2, 2, 20, 22), config=cfg)
        self.assertFalse(q_tiny.accepted)
        self.assertIn("low_resolution", q_tiny.rejection_reasons)

        # Excessive head yaw
        lms_yaw = [
            (30.0, 60.0),
            (95.0, 60.0),
            (105.0, 92.0),  # nose shifted way past left eye -> extreme yaw
            (45.0, 130.0),
            (95.0, 130.0),
        ]
        q_yaw = assess_face_quality(sharp, (18, 18, 140, 162), 0.95, lms_yaw, config=cfg)
        self.assertFalse(q_yaw.accepted)
        self.assertIn("excessive_yaw", q_yaw.rejection_reasons)

        # Low detector confidence
        q_det = assess_face_quality(sharp, (18, 18, 140, 162), 0.56, _frontal_landmarks(18, 18, 122, 144), config=cfg)
        self.assertFalse(q_det.accepted)
        self.assertIn("low_detection_confidence", q_det.rejection_reasons)

        # Near-identical frame deduplication (do not store dozens of identical photos)
        q_good = assess_face_quality(sharp, (18, 18, 140, 162), 0.95, _frontal_landmarks(18, 18, 122, 144), config=cfg)
        self.assertTrue(q_good.accepted)
        ok_first, _ = is_informative_sample(q_good, [], 100.0, cfg)
        self.assertTrue(ok_first)
        prev = [{"captured_at": 100.0, "quality_score": q_good.quality_score, "head_yaw": q_good.head_yaw,
                 "head_pitch": q_good.head_pitch, "visual_signature": q_good.visual_signature}]
        ok_dup, reason_dup = is_informative_sample(q_good, prev, 102.0, cfg)
        self.assertFalse(ok_dup)
        self.assertEqual(reason_dup, "near_identical_frame")

    def test_10_scale_110_people_7_cameras_measured_rates_and_nonblocking(self):
        """Measure experimental FMR, FNMR, duplication rate, identity switch rate, and latency across 7 cameras & 110 people."""
        num_authorized = 20
        num_visitors = 90
        total_people = num_authorized + num_visitors  # 110 people
        cams = [f"cam-porta-{i}" for i in range(1, 8)]

        id_vectors: Dict[int, np.ndarray] = {}
        gallery: List[AuthorizedIdentity] = []
        for pid in range(1, total_people + 1):
            vec = _rng_unit_vec(10000 + pid, 128)
            id_vectors[pid] = vec
            if pid <= num_authorized:
                gallery.append(
                    AuthorizedIdentity(
                        person_id=f"auth_{pid}",
                        tracking_global_id=None,
                        display_code=f"CAD-{pid:03d}",
                        full_name=f"Participante {pid:03d}",
                        legal_basis="CONSENT",
                        authorized=True,
                        embeddings=[vec],
                    )
                )

        engine = MockPixelTagFaceEngine(identity_vectors=id_vectors, )
        engine.simulate_work_ms = 0.3
        pol = ValidationPolicy(
            confirm_threshold=0.42,
            probable_threshold=0.32,
            ambiguity_margin=0.05,
            min_confirm_frames=3,
            min_confirm_span_s=1.2,
            allow_auto_nominal_id=True,
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            def save_tmp(crop_bgr, camera_id, tracker_id, box, quality):
                return f"/snapshots/{camera_id}_{tracker_id}.jpg"

            processor = AsyncFaceProcessor(
                engine=engine,
                policy=pol,
                max_queue_size=64,
                min_track_interval_s=0.05,
                snapshot_saver=save_tmp,
                start_thread=True,
            )
            processor.update_authorized_gallery(gallery)
            tracker = GlobalTracker(allow_unlisted_routes=True, zones={c: f"z{(i % 2)}" for i, c in enumerate(cams)})

            base_variants = [_make_sharp_face_image(brightness=128 + s * 6, variant=s) for s in range(4)]
            base_blur = cv2.GaussianBlur(base_variants[0], (15, 15), 5.0)
            offer_durations_ms: List[float] = []

            assigned_gids_by_pid: Dict[int, set] = {}
            true_positive_confirms = 0
            false_matches = 0
            unauthorized_nominal_confirms = 0

            try:
                # Simulate multi-camera traversal for all 110 individuals
                t0 = 1000.0
                for step in range(4):
                    for pid in range(1, total_people + 1):
                        cam = cams[(pid + step) % 7]
                        trk_id = pid * 10 + step
                        track_key = f"trk:{pid}"
                        # Include periodic blurred frame on step==1 for visitors 50..65 to verify quality gate under load
                        crop = _tag_crop(base_blur if (step == 1 and 50 <= pid <= 65) else base_variants[step], pid, jitter_idx=step + 1)

                        o0 = time.perf_counter()
                        processor.offer(
                            FaceTask(
                                track_key=track_key,
                                camera_id=cam,
                                tracker_id=trk_id,
                                person_crop_bgr=crop,
                                crop_origin=(0, 0),
                                captured_at=t0 + step * 1.4 + pid * 0.002,
                            )
                        )
                        offer_durations_ms.append((time.perf_counter() - o0) * 1000.0)

                        # Global tracker step using distinct body vector per person
                        body_v = _rng_unit_vec(20000 + pid, 1024)
                        gid = tracker.observe(
                            cam,
                            trk_id,
                            body_v,
                            at=t0 + step * 3.0 + pid * 0.01,
                            face_vector=id_vectors[pid],
                            has_face=True,
                        )
                        if gid:
                            assigned_gids_by_pid.setdefault(pid, set()).add(gid)

                    processor.drain(timeout_s=5.0)

                # Evaluate measured classification outcomes across all 110 tracks
                for pid in range(1, total_people + 1):
                    out = processor.get_outcome(f"trk:{pid}")
                    self.assertIsNotNone(out)
                    if pid <= num_authorized:
                        if out.state == "CONFIRMED_IDENTITY" and out.candidate and out.candidate.person_id == f"auth_{pid}":
                            true_positive_confirms += 1
                        elif out.state in ("CONFIRMED_IDENTITY", "PROBABLE_MATCH") and out.candidate and out.candidate.person_id != f"auth_{pid}":
                            false_matches += 1
                    else:
                        if out.state == "CONFIRMED_IDENTITY":
                            unauthorized_nominal_confirms += 1
                        if out.state in ("PROBABLE_MATCH", "CONFIRMED_IDENTITY") and out.candidate is not None:
                            false_matches += 1

                # Measured experimental metrics
                fmr = false_matches / total_people
                fnmr = (num_authorized - true_positive_confirms) / num_authorized
                duplicated_people = sum(1 for gids in assigned_gids_by_pid.values() if len(gids) > 1)
                duplication_rate = duplicated_people / total_people
                gid_owners: Dict[str, set] = {}
                for pid, gids in assigned_gids_by_pid.items():
                    for gid in gids:
                        gid_owners.setdefault(gid, set()).add(pid)
                identity_switches = sum(max(0, len(owners) - 1) for owners in gid_owners.values())
                switch_rate = identity_switches / total_people
                p95_offer_ms = float(np.percentile(offer_durations_ms, 95))
                metrics = processor.get_metrics()
            finally:
                processor.stop()

            self.assertEqual(unauthorized_nominal_confirms, 0, "Visitors must never receive confirmed nominal identity")
            self.assertLessEqual(fmr, 0.01, f"False match rate too high: {fmr}")
            self.assertLessEqual(fnmr, 0.05, f"False non-match rate too high: {fnmr}")
            self.assertLessEqual(duplication_rate, 0.05, f"Duplication rate too high: {duplication_rate}")
            self.assertEqual(identity_switches, 0, f"Unexpected identity switches: {identity_switches}")
            self.assertLess(p95_offer_ms, 2.0, f"YOLO loop offer blocked too long: p95={p95_offer_ms}ms")
            self.assertGreater(metrics["processedTotal"], 0)
            # Keep deterministic visibility of measured experimental summary in verbose output
            print(
                f"\n[10-SCALE BENCHMARK 110p/7cams] FMR={fmr:.4f} FNMR={fnmr:.4f} "
                f"DupRate={duplication_rate:.4f} SwitchRate={switch_rate:.4f} "
                f"OfferP95={p95_offer_ms:.3f}ms WorkerMean={metrics['meanLatencyMs']}ms"
            )


if __name__ == "__main__":
    unittest.main()
