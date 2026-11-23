"""Temporal multi-frame facial validation and authorized gallery matcher.

Key invariants:
- A single captured frame NEVER produces CONFIRMED_IDENTITY.
- Only informative, quality-validated, non-duplicate frames contribute biometric evidence.
- Requires multi-frame temporal span, intra-track embedding consistency, and calibrated
  Top-1 vs Top-2 margin before proposing CONFIRMED_IDENTITY.
- Biometric matching runs strictly against explicitly authorized gallery entries.
- Ambiguous or diverging tracks preserve separation and surface PROBABLE_MATCH for
  human review.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence

import numpy as np

from .face_engine import cosine_similarity, l2_normalize
from .face_quality import FaceQualityConfig, FaceQualityResult, is_informative_sample


@dataclass
class ValidationPolicy:
    confirm_threshold: float = 0.42
    probable_threshold: float = 0.32
    ambiguity_margin: float = 0.05
    min_confirm_frames: int = 3
    min_confirm_span_s: float = 1.5
    min_intra_track_consistency: float = 0.46
    min_mean_quality_confirm: float = 0.62
    require_legal_basis: bool = True
    allow_auto_nominal_id: bool = False
    max_samples_per_track: int = 6


@dataclass
class AuthorizedIdentity:
    person_id: str
    display_code: str
    full_name: Optional[str]
    legal_basis: str
    authorized: bool
    embeddings: List[np.ndarray] = field(default_factory=list)
    tracking_global_id: Optional[str] = None

    def is_valid(self) -> bool:
        return bool(
            self.authorized
            and self.legal_basis
            and self.legal_basis.upper() != "NONE"
            and len(self.embeddings) > 0
        )


@dataclass
class ValidatedSampleEntry:
    captured_at: float
    camera_id: str
    quality: FaceQualityResult
    embedding: np.ndarray
    image_path: Optional[str] = None


@dataclass
class MatchCandidateSummary:
    person_id: str
    tracking_global_id: Optional[str]
    display_code: str
    full_name: Optional[str]
    score: float
    legal_basis: str


@dataclass
class ValidationOutcome:
    state: str
    best_quality_score: Optional[float]
    best_image_path: Optional[str]
    frames_evaluated: int
    temporal_span_s: float
    intra_track_consistency: float
    divergent: bool
    ambiguous: bool
    candidate: Optional[MatchCandidateSummary]
    runner_up: Optional[MatchCandidateSummary]
    match_score: Optional[float]
    confirm_threshold: float
    probable_threshold: float
    margin: Optional[float]
    notes: List[str] = field(default_factory=list)

    def to_payload(self) -> dict:
        return {
            "state": self.state,
            "bestQualityScore": round(float(self.best_quality_score), 4) if self.best_quality_score is not None else None,
            "bestImagePath": self.best_image_path,
            "framesEvaluated": int(self.frames_evaluated),
            "temporalSpanS": round(float(self.temporal_span_s), 2),
            "intraTrackConsistency": round(float(self.intra_track_consistency), 4),
            "divergent": self.divergent,
            "ambiguous": self.ambiguous,
            "matchScore": round(float(self.match_score), 4) if self.match_score is not None else None,
            "confirmThreshold": round(float(self.confirm_threshold), 4),
            "probableThreshold": round(float(self.probable_threshold), 4),
            "margin": round(float(self.margin), 4) if self.margin is not None else None,
            "candidate": (
                {
                    "personId": self.candidate.person_id,
                    "trackingGlobalId": self.candidate.tracking_global_id,
                    "displayCode": self.candidate.display_code,
                    "fullName": self.candidate.full_name,
                    "score": round(float(self.candidate.score), 4),
                    "legalBasis": self.candidate.legal_basis,
                }
                if self.candidate
                else None
            ),
            "runnerUp": (
                {
                    "personId": self.runner_up.person_id,
                    "displayCode": self.runner_up.display_code,
                    "score": round(float(self.runner_up.score), 4),
                }
                if self.runner_up
                else None
            ),
            "notes": list(self.notes),
        }


class TrackFaceAccumulator:
    """Tracks multi-frame facial evidence for one track/identity session."""

    def __init__(self, track_key: str) -> None:
        self.track_key = track_key
        self.samples: List[ValidatedSampleEntry] = []
        self.last_detection_score: float = 0.0
        self.best_rejected_path: Optional[str] = None
        self.best_rejected_quality: float = 0.0
        self.face_detected_seen: bool = False
        self.photo_captured_seen: bool = False

    def note_detection_only(self, det_score: float, captured_path: Optional[str] = None, quality: float = 0.0) -> None:
        self.face_detected_seen = True
        self.last_detection_score = max(self.last_detection_score, float(det_score))
        if captured_path:
            self.photo_captured_seen = True
            if quality >= self.best_rejected_quality:
                self.best_rejected_quality = float(quality)
                self.best_rejected_path = captured_path

    def should_accept_sample(
        self,
        quality: FaceQualityResult,
        now_ts: float,
        q_cfg: Optional[FaceQualityConfig] = None,
    ) -> tuple[bool, str]:
        prev_dicts = [
            {
                "captured_at": s.captured_at,
                "quality_score": s.quality.quality_score,
                "head_yaw": s.quality.head_yaw,
                "head_pitch": s.quality.head_pitch,
                "visual_signature": s.quality.visual_signature,
            }
            for s in self.samples
        ]
        return is_informative_sample(quality, prev_dicts, now_ts, q_cfg)

    def add_validated_sample(
        self,
        quality: FaceQualityResult,
        embedding: np.ndarray,
        camera_id: str,
        now_ts: float,
        image_path: Optional[str] = None,
        max_samples: int = 6,
    ) -> Optional[ValidatedSampleEntry]:
        norm_vec = l2_normalize(embedding)
        if not quality.accepted or norm_vec is None:
            return None
        self.face_detected_seen = True
        self.photo_captured_seen = True
        entry = ValidatedSampleEntry(
            captured_at=float(now_ts),
            camera_id=camera_id,
            quality=quality,
            embedding=norm_vec,
            image_path=image_path,
        )
        self.samples.append(entry)
        # Keep earliest diverse samples + top-quality ones up to max_samples
        if len(self.samples) > max_samples:
            earliest = min(self.samples, key=lambda s: s.captured_at)
            others = [s for s in self.samples if s is not earliest]
            others.sort(key=lambda s: s.quality.quality_score, reverse=True)
            kept = [earliest] + others[: max_samples - 1]
            kept.sort(key=lambda s: s.captured_at)
            self.samples = kept
        return entry

    def compute_centroid_and_consistency(
        self, policy: ValidationPolicy
    ) -> tuple[Optional[np.ndarray], float, bool]:
        if not self.samples:
            return None, 0.0, False
        if len(self.samples) == 1:
            return self.samples[0].embedding, 1.0, False

        # Compute pairwise similarity matrix to spot divergent samples (e.g. accidental ID swap)
        vecs = [s.embedding for s in self.samples]
        pair_sims: List[float] = []
        per_sample_mean: List[float] = []
        for i, vi in enumerate(vecs):
            sims_i = [cosine_similarity(vi, vj) for j, vj in enumerate(vecs) if i != j]
            mean_i = float(np.mean(sims_i)) if sims_i else 1.0
            per_sample_mean.append(mean_i)
            for j in range(i + 1, len(vecs)):
                pair_sims.append(cosine_similarity(vi, vecs[j]))

        min_pair = min(pair_sims) if pair_sims else 1.0
        mean_consistency = float(np.mean(pair_sims)) if pair_sims else 1.0
        divergent = min_pair < policy.min_intra_track_consistency

        # Weighted average excluding clear outliers for centroid robustness, while preserving `divergent` flag
        weighted = np.zeros_like(vecs[0], dtype=np.float32)
        for s, consistency_i in zip(self.samples, per_sample_mean):
            if consistency_i < policy.min_intra_track_consistency * 0.85 and len(self.samples) >= 3:
                continue
            w = max(0.05, float(s.quality.quality_score) ** 2)
            weighted += w * s.embedding

        centroid = l2_normalize(weighted)
        if centroid is None:
            centroid = l2_normalize(np.mean(vecs, axis=0))
        return centroid, mean_consistency, divergent

    def evaluate(
        self,
        authorized_gallery: Sequence[AuthorizedIdentity],
        policy: Optional[ValidationPolicy] = None,
    ) -> ValidationOutcome:
        pol = policy or ValidationPolicy()
        notes: List[str] = []

        if not self.samples:
            if self.photo_captured_seen:
                return ValidationOutcome(
                    state="PHOTO_CAPTURED",
                    best_quality_score=self.best_rejected_quality if self.best_rejected_path else None,
                    best_image_path=self.best_rejected_path,
                    frames_evaluated=0,
                    temporal_span_s=0.0,
                    intra_track_consistency=0.0,
                    divergent=False,
                    ambiguous=False,
                    candidate=None,
                    runner_up=None,
                    match_score=None,
                    confirm_threshold=pol.confirm_threshold,
                    probable_threshold=pol.probable_threshold,
                    margin=None,
                    notes=["Foto operacional sem aprovação nos critérios biométricos mínimos."],
                )
            state = "FACE_DETECTED" if self.face_detected_seen else "PERSON_DETECTED"
            return ValidationOutcome(
                state=state,
                best_quality_score=None,
                best_image_path=None,
                frames_evaluated=0,
                temporal_span_s=0.0,
                intra_track_consistency=0.0,
                divergent=False,
                ambiguous=False,
                candidate=None,
                runner_up=None,
                match_score=None,
                confirm_threshold=pol.confirm_threshold,
                probable_threshold=pol.probable_threshold,
                margin=None,
                notes=["Aguardando amostras faciais válidas."],
            )

        best_sample = max(self.samples, key=lambda s: s.quality.quality_score)
        best_path = best_sample.image_path or self.best_rejected_path
        mean_quality = float(np.mean([s.quality.quality_score for s in self.samples]))
        span_s = max(0.0, max(s.captured_at for s in self.samples) - min(s.captured_at for s in self.samples))

        centroid, consistency, divergent = self.compute_centroid_and_consistency(pol)
        if divergent:
            notes.append("Divergência facial detectada entre quadros da mesma trilha.")

        # Match against strictly authorized gallery references only
        valid_gallery = [g for g in authorized_gallery if (not pol.require_legal_basis or g.is_valid())]
        scored: List[MatchCandidateSummary] = []
        if centroid is not None and valid_gallery:
            for person in valid_gallery:
                if not person.embeddings:
                    continue
                # Score combines centroid match + top sample match to resist single-pose bias
                ref_scores = [cosine_similarity(centroid, ref) for ref in person.embeddings]
                centroid_sim = max(ref_scores) if ref_scores else 0.0
                sample_sims = [
                    max(cosine_similarity(s.embedding, ref) for ref in person.embeddings)
                    for s in self.samples
                ]
                top_k = sorted(sample_sims, reverse=True)[: min(3, len(sample_sims))]
                multi_sim = float(np.mean(top_k)) if top_k else centroid_sim
                score = float(0.6 * centroid_sim + 0.4 * multi_sim)
                scored.append(
                    MatchCandidateSummary(
                        person_id=person.person_id,
                        tracking_global_id=person.tracking_global_id,
                        display_code=person.display_code,
                        full_name=person.full_name,
                        score=score,
                        legal_basis=person.legal_basis,
                    )
                )
        scored.sort(key=lambda c: c.score, reverse=True)

        top = scored[0] if scored else None
        runner = scored[1] if len(scored) > 1 else None
        if top is None:
            return ValidationOutcome(
                state="FACE_VALIDATED" if len(self.samples) < pol.min_confirm_frames else "UNIDENTIFIED",
                best_quality_score=best_sample.quality.quality_score,
                best_image_path=best_path,
                frames_evaluated=len(self.samples),
                temporal_span_s=span_s,
                intra_track_consistency=consistency,
                divergent=divergent,
                ambiguous=False,
                candidate=None,
                runner_up=None,
                match_score=None,
                confirm_threshold=pol.confirm_threshold,
                probable_threshold=pol.probable_threshold,
                margin=None,
                notes=notes + (["Sem referências autorizadas na galeria para comparação nominal."] if not valid_gallery else []),
            )

        margin = float(top.score - runner.score) if runner is not None else float(top.score)
        ambiguous = runner is not None and top.score >= pol.probable_threshold and margin < pol.ambiguity_margin
        if ambiguous:
            notes.append(f"Correspondência ambígua (margem {margin:.3f} < {pol.ambiguity_margin:.3f}).")

        # Insufficient evidence to link to any candidate
        if top.score < pol.probable_threshold:
            state = "UNIDENTIFIED" if len(self.samples) >= pol.min_confirm_frames else "FACE_VALIDATED"
            if state == "UNIDENTIFIED":
                notes.append("Score abaixo do limiar provável após múltiplas amostras válidas.")
            return ValidationOutcome(
                state=state,
                best_quality_score=best_sample.quality.quality_score,
                best_image_path=best_path,
                frames_evaluated=len(self.samples),
                temporal_span_s=span_s,
                intra_track_consistency=consistency,
                divergent=divergent,
                ambiguous=False,
                candidate=None,
                runner_up=None,
                match_score=top.score,
                confirm_threshold=pol.confirm_threshold,
                probable_threshold=pol.probable_threshold,
                margin=margin,
                notes=notes,
            )

        # Check all multi-frame criteria for automatic confirmation (if enabled in policy)
        distinct_cameras = len({s.camera_id for s in self.samples})
        span_ok = span_s >= pol.min_confirm_span_s or distinct_cameras >= 2
        frames_ok = len(self.samples) >= pol.min_confirm_frames
        quality_ok = mean_quality >= pol.min_mean_quality_confirm
        score_ok = top.score >= pol.confirm_threshold
        margin_ok = margin >= pol.ambiguity_margin

        can_confirm = (
            pol.allow_auto_nominal_id
            and score_ok
            and frames_ok
            and span_ok
            and quality_ok
            and margin_ok
            and not divergent
            and not ambiguous
        )

        if not frames_ok:
            notes.append(f"Amostras insuficientes para confirmação ({len(self.samples)}/{pol.min_confirm_frames}).")
        elif not span_ok:
            notes.append(f"Janela temporal curta ({span_s:.1f}s < {pol.min_confirm_span_s:.1f}s).")
        elif not pol.allow_auto_nominal_id:
            notes.append("Política exige confirmação humana para identificação nominal.")

        state = "CONFIRMED_IDENTITY" if can_confirm else "PROBABLE_MATCH"
        return ValidationOutcome(
            state=state,
            best_quality_score=best_sample.quality.quality_score,
            best_image_path=best_path,
            frames_evaluated=len(self.samples),
            temporal_span_s=span_s,
            intra_track_consistency=consistency,
            divergent=divergent,
            ambiguous=ambiguous,
            candidate=top,
            runner_up=runner if ambiguous else None,
            match_score=top.score,
            confirm_threshold=pol.confirm_threshold,
            probable_threshold=pol.probable_threshold,
            margin=margin,
            notes=notes,
        )

