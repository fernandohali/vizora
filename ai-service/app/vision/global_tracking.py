"""Session-scoped, conservative multi-camera appearance and facial association."""
import os
import threading
import time
import secrets
from collections import deque
from pathlib import Path

import numpy as np


class AppearanceEncoder:
    """Visual features combining YuNet + SFace facial biometrics and torso ResNet18 + HSV."""

    _shared_lock = threading.Lock()
    _shared_resnet = None
    _shared_transform = None
    _shared_face_detector = None
    _shared_face_recognizer = None
    _shared_provider = "CPUExecutionProvider"
    _shared_device = "cpu"

    def __init__(self):
        import cv2
        import torch
        from torchvision.models import ResNet18_Weights, resnet18

        self.torch = torch
        self.cv2 = cv2
        self.lock = AppearanceEncoder._shared_lock

        with AppearanceEncoder._shared_lock:
            if AppearanceEncoder._shared_resnet is None:
                weights = ResNet18_Weights.DEFAULT
                AppearanceEncoder._shared_transform = weights.transforms()
                appearance_model = Path(__file__).resolve().parents[2] / "models" / "appearance-resnet18.onnx"
                if appearance_model.is_file():
                    try:
                        import onnxruntime as ort

                        options = ort.SessionOptions()
                        options.enable_mem_pattern = False
                        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                        session = ort.InferenceSession(
                            str(appearance_model), sess_options=options,
                            providers=["DmlExecutionProvider", "CPUExecutionProvider"],
                        )
                        AppearanceEncoder._shared_resnet = session
                        AppearanceEncoder._shared_provider = session.get_providers()[0]
                    except Exception as exc:
                        print(f"ONNX de aparÃªncia indisponÃ­vel: {type(exc).__name__}")
                if AppearanceEncoder._shared_resnet is None:
                    model = resnet18(weights=weights)
                    model.fc = torch.nn.Identity()
                    model.eval()
                    device = "cuda:0" if (torch.cuda.is_available()
                                          and os.getenv("UEFLUX_DEVICE", "auto").lower() != "cpu") else "cpu"
                    AppearanceEncoder._shared_resnet = model.to(device)
                    AppearanceEncoder._shared_device = device
                    AppearanceEncoder._shared_provider = "PyTorch CUDA" if device != "cpu" else "PyTorch CPU"

            if AppearanceEncoder._shared_face_detector is None:
                model_Candidates = [
                    Path("/app/models/face_detection_yunet_2023mar.onnx"),
                    Path(__file__).resolve().parents[2] / "models" / "face_detection_yunet_2023mar.onnx",
                ]
                for det_path in model_Candidates:
                    if det_path.exists():
                        try:
                            AppearanceEncoder._shared_face_detector = cv2.FaceDetectorYN.create(
                                str(det_path), "", (320, 320), 0.58, 0.3, 5000
                            )
                            break
                        except Exception:
                            pass

            if AppearanceEncoder._shared_face_recognizer is None:
                rec_Candidates = [
                    Path("/app/models/face_recognition_sface_2021dec.onnx"),
                    Path(__file__).resolve().parents[2] / "models" / "face_recognition_sface_2021dec.onnx",
                ]
                for rec_path in rec_Candidates:
                    if rec_path.exists():
                        try:
                            AppearanceEncoder._shared_face_recognizer = cv2.FaceRecognizerSF.create(
                                str(rec_path), ""
                            )
                            break
                        except Exception:
                            pass

        self.model = AppearanceEncoder._shared_resnet
        self.transform = AppearanceEncoder._shared_transform
        self.provider = AppearanceEncoder._shared_provider
        self.device = AppearanceEncoder._shared_device
        self.face_detector = AppearanceEncoder._shared_face_detector
        self.face_recognizer = AppearanceEncoder._shared_face_recognizer

    def detect_and_crop_face(self, bgr, box, mask=None):
        """Detecta e avalia qualidade objetiva de um rosto humano dentro da caixa da pessoa.

        Retorna (face_portrait_bgr, face_score, face_vec) quando o rosto passa nos
        criterios minimos de qualidade; retorna (None, 0.0, None) se inadequado.
        """
        portrait, quality_res, face_vec = self.detect_and_assess_face(bgr, box)
        if not quality_res or not quality_res.get("accepted"):
            return None, 0.0, None
        return portrait, float(quality_res.get("detectionScore", 0.0)), face_vec

    def detect_and_assess_face(self, bgr, box, other_person_boxes=None):
        """Versao detalhada com metricas objetivas de nitidez, resolucao, pose e oclusao."""
        if bgr is None or bgr.size == 0 or self.face_detector is None:
            return None, None, None

        from .face_quality import assess_face_quality

        cv2 = self.cv2
        h_frame, w_frame = bgr.shape[:2]
        x1, y1, x2, y2 = [int(v) for v in box]
        x1, y1 = max(0, x1), max(0, y1)
        x2, y2 = min(w_frame, x2), min(h_frame, y2)
        bw = x2 - x1
        bh = y2 - y1
        if bw < 28 or bh < 45:
            return None, None, None

        # Região superior da pessoa onde a cabeça pode estar (com margem superior/lateral)
        pad_x = max(12, int(bw * 0.18))
        pad_top = max(12, int(bh * 0.12))
        rx1 = max(0, x1 - pad_x)
        ry1 = max(0, y1 - pad_top)
        rx2 = min(w_frame, x2 + pad_x)
        ry2 = min(h_frame, y1 + max(48, int(bh * 0.62)))

        head_region = bgr[ry1:ry2, rx1:rx2]
        rh, rw = head_region.shape[:2]
        if rw < 24 or rh < 24:
            return None, None, None

        with self.lock:
            self.face_detector.setInputSize((rw, rh))
            _, faces = self.face_detector.detect(head_region)

        if faces is None or len(faces) == 0:
            return None, None, None

        best_face = None
        best_score = 0.0
        for face in faces:
            fx, fy, fw, fh = float(face[0]), float(face[1]), float(face[2]), float(face[3])
            score = float(face[14])
            if score < 0.50 or fw < 20 or fh < 24:
                continue
            aspect = fw / max(1.0, fh)
            if not (0.55 <= aspect <= 1.45):
                continue
            if score > best_score:
                best_score = score
                best_face = face

        if best_face is None:
            return None, None, None

        fx, fy, fw, fh = [float(v) for v in best_face[:4]]
        landmarks = [
            (float(best_face[4]), float(best_face[5])),
            (float(best_face[6]), float(best_face[7])),
            (float(best_face[8]), float(best_face[9])),
            (float(best_face[10]), float(best_face[11])),
            (float(best_face[12]), float(best_face[13])),
        ]
        other_local = None
        if other_person_boxes:
            other_local = [
                (pb[0] - rx1, pb[1] - ry1, pb[2] - rx1, pb[3] - ry1)
                for pb in other_person_boxes
            ]

        q_res = assess_face_quality(
            head_region,
            (fx, fy, fx + fw, fy + fh),
            best_score,
            landmarks=landmarks,
            other_person_boxes=other_local,
        )

        # Recorte de retrato 3:4 centralizado no rosto detectado
        abs_cx = rx1 + fx + fw * 0.5
        abs_cy = ry1 + fy + fh * 0.5
        crop_w = max(56, int(fw * 2.1))
        crop_h = max(68, int(crop_w * 1.15))
        cx1 = max(0, int(abs_cx - crop_w * 0.5))
        cy1 = max(0, int(abs_cy - crop_h * 0.44))
        cx2 = min(w_frame, cx1 + crop_w)
        cy2 = min(h_frame, cy1 + crop_h)
        if cx2 - cx1 < 32 or cy2 - cy1 < 36:
            return None, q_res.to_payload(), None

        portrait = bgr[cy1:cy2, cx1:cx2].copy()
        if not q_res.accepted:
            return portrait, q_res.to_payload(), None

        face_vec = None
        if self.face_recognizer is not None:
            try:
                with self.lock:
                    aligned = self.face_recognizer.alignCrop(head_region, best_face)
                    feat = self.face_recognizer.feature(aligned)
                feat = np.asarray(feat, dtype=np.float32).flatten()
                fnorm = np.linalg.norm(feat)
                if fnorm > 0:
                    face_vec = feat / fnorm
            except Exception:
                face_vec = None

        return portrait, q_res.to_payload(), face_vec

    def encode(self, bgr, box, mask=None):
        from PIL import Image

        cv2 = self.cv2
        h_frame, w_frame = bgr.shape[:2]
        x1, y1, x2, y2 = [int(v) for v in box]
        x1, y1 = max(0, x1), max(0, y1)
        x2, y2 = min(w_frame, x2), min(h_frame, y2)
        bw = x2 - x1
        bh = y2 - y1
        if bh < 32 or bw < 16:
            return None

        # Foca no tronco central para evitar que parede/fundo alterem o vetor da pessoa
        tx1 = max(x1, int(x1 + bw * 0.14))
        tx2 = min(x2, int(x2 - bw * 0.14))
        ty1 = max(y1, int(y1 + bh * 0.16))
        ty2 = min(y2, int(y1 + bh * 0.78))
        torso_crop = bgr[ty1:ty2, tx1:tx2]
        if torso_crop.shape[0] < 16 or torso_crop.shape[1] < 12:
            torso_crop = bgr[y1:y2, x1:x2]

        # 1. Color histogram in HSV focused on clothing
        hsv = cv2.cvtColor(torso_crop, cv2.COLOR_BGR2HSV)
        hist = cv2.calcHist([hsv], [0, 1, 2], None, [8, 8, 8], [0, 180, 0, 256, 0, 256])
        hist_norm = cv2.normalize(hist, hist).flatten()

        # 2. Deep visual embedding from ResNet18
        image = Image.fromarray(torso_crop[:, :, ::-1])
        tensor = self.transform(image).unsqueeze(0)
        with self.lock:
            if hasattr(self.model, "run"):
                input_name = self.model.get_inputs()[0].name
                vector = self.model.run(None, {input_name: tensor.numpy()})[0][0]
            else:
                with self.torch.inference_mode():
                    vector = self.model(tensor.to(self.device))[0].float().cpu().numpy()
        norm = np.linalg.norm(vector)
        if norm > 0:
            vector = vector / norm
        else:
            vector = np.zeros(512, dtype=np.float32)

        # 3. Concatenate normalized deep features and color features
        combined = np.concatenate([vector * 0.65, hist_norm * 0.35])
        c_norm = np.linalg.norm(combined)
        return combined / c_norm if c_norm > 0 else None


class GlobalTracker:
    def __init__(self, routes=None, threshold=0.48, margin=0.02, retention_seconds=3600,
                 probable_threshold=0.36, same_camera_seconds=3600, same_camera_distance=1.0,
                 reversal_guard_seconds=5, duplicate_window_seconds=15,
                 zones=None, allow_unlisted_routes=False,
                 face_confirm_threshold=0.42, face_probable_threshold=0.32,
                 face_conflict_threshold=0.22):
        self.routes = routes or {}
        self.zones = zones or {}
        self.allow_unlisted_routes = bool(allow_unlisted_routes)
        self.threshold = threshold
        self.margin = margin
        self.retention_seconds = retention_seconds
        self.probable_threshold = probable_threshold
        self.same_camera_seconds = same_camera_seconds
        self.same_camera_distance = same_camera_distance
        self.reversal_guard_seconds = reversal_guard_seconds
        self.face_confirm_threshold = face_confirm_threshold
        self.face_probable_threshold = face_probable_threshold
        self.face_conflict_threshold = face_conflict_threshold
        # Mesmo ID e mesmo sentido dentro desta janela = a mesma passagem vista de novo
        # (outra câmera do mesmo portal ou o track perdido e recuperado). Fora dela é uma
        # passagem nova: antes o bloqueio valia até o sentido contrário (até 1 h), e como a
        # associação visual junta pessoas parecidas no mesmo ID, ~metade das passagens
        # reais de um evento cheio era descartada como "duplicada".
        self.duplicate_window_seconds = duplicate_window_seconds
        self.lock = threading.RLock()
        self.people = {}
        self.local = {}
        self.visible = {}
        self.pending = {}
        self.pending_vectors = {}
        self.pending_positions = {}
        self.duplicates_avoided = 0
        self.session_entries = 0
        self.session_exits = 0
        self.occupancy = 0
        self.next_id = 1
        self.session_id = secrets.token_hex(3).upper()
        self.events = deque(maxlen=2000)

    def reset(self):
        with self.lock:
            self.people.clear()
            self.local.clear()
            self.visible.clear()
            self.pending.clear()
            self.pending_vectors.clear()
            self.pending_positions.clear()
            self.duplicates_avoided = 0
            self.session_entries = 0
            self.session_exits = 0
            self.occupancy = 0
            self.next_id = 1
            self.session_id = secrets.token_hex(3).upper()
            self.events.clear()

    def set_visible(self, camera_id, track_ids):
        with self.lock:
            self.visible[camera_id] = {int(track_id) for track_id in track_ids}

    def identity(self, camera_id, track_id):
        with self.lock:
            return self.local.get((camera_id, int(track_id)))

    def mark_unresolved(self, camera_id, track_id, reason='appearance_unavailable', at=None):
        at = time.time() if at is None else at
        key = (camera_id, int(track_id))
        with self.lock:
            item = self.pending.setdefault(key, {'camera_id': camera_id, 'tracker_id': int(track_id),
                                                 'timestamp': at, 'state': 'unresolved',
                                                 'candidates': []})
            item['reason'] = reason

    def set_snapshot(self, global_id, snapshot_path, has_face=True, quality_score=None, biometric_state=None):
        with self.lock:
            person = self.people.get(global_id)
            if person is not None and snapshot_path:
                prev_q = person.get('quality_score') or 0.0
                if quality_score is None or float(quality_score) >= float(prev_q) or not person.get('snapshot'):
                    person['snapshot'] = snapshot_path
                    if quality_score is not None:
                        person['quality_score'] = float(quality_score)
                if has_face:
                    person['has_face'] = True
                if biometric_state and person.get('biometric_state') != 'CONFIRMED_IDENTITY':
                    person['biometric_state'] = biometric_state

    def set_biometric_status(self, global_id, *, biometric_state=None, quality_score=None,
                             match_score=None, match_threshold=None, frames_evaluated=None,
                             authorized_person_id=None, authorized_name=None,
                             is_duplicate_suspect=None, duplicate_of=None):
        with self.lock:
            person = self.people.get(global_id)
            if person is None:
                return
            if biometric_state is not None:
                person['biometric_state'] = biometric_state
            if quality_score is not None:
                person['quality_score'] = max(float(quality_score), float(person.get('quality_score') or 0.0))
            if match_score is not None:
                person['match_score'] = float(match_score)
            if match_threshold is not None:
                person['match_threshold'] = float(match_threshold)
            if frames_evaluated is not None:
                person['frames_evaluated'] = max(int(frames_evaluated), int(person.get('frames_evaluated') or 0))
            if authorized_person_id is not None:
                person['authorized_person_id'] = authorized_person_id
            if authorized_name is not None:
                person['authorized_name'] = authorized_name
            if is_duplicate_suspect is not None:
                person['is_duplicate_suspect'] = bool(is_duplicate_suspect)
            if duplicate_of is not None:
                person['duplicate_of'] = duplicate_of

    def get_snapshot(self, global_id):
        with self.lock:
            person = self.people.get(global_id)
            return person.get('snapshot') if person else None

    def _match_similarity(self, person, vector):
        if vector is None or person.get('vector') is None:
            return 0.0
        vectors = person.get('vectors')
        if not vectors:
            return float(np.dot(vector, person['vector']))
        return max(float(np.dot(vector, v)) for v in vectors)

    def _match_face_similarity(self, person, face_vector):
        if face_vector is None:
            return 0.0
        fvecs = person.get('face_vectors')
        if not fvecs:
            return 0.0
        return max(float(np.dot(face_vector, fv)) for fv in fvecs)

    def observe(self, camera_id, track_id, vector, at=None, position=None,
                snapshot=None, face_vector=None, has_face=False, allow_new=True,
                quality_score=None, biometric_state=None, face_frames_count=None):
        at = time.time() if at is None else at
        key = (camera_id, int(track_id))
        with self.lock:
            self._expire(at)
            if key in self.local:
                person = self.people.get(self.local[key])
                if person is not None:
                    person['last_seen'] = at
                    person['last_camera'] = camera_id
                    person['last_track_id'] = int(track_id)
                    person['frames_seen'] = person.get('frames_seen', 0) + 1
                    if snapshot:
                        prev_q = person.get('quality_score') or 0.0
                        if quality_score is None or float(quality_score) >= float(prev_q) or not person.get('snapshot'):
                            person['snapshot'] = snapshot
                            if quality_score is not None:
                                person['quality_score'] = float(quality_score)
                    if has_face:
                        person['has_face'] = True
                    if biometric_state and person.get('biometric_state') != 'CONFIRMED_IDENTITY':
                        person['biometric_state'] = biometric_state
                    if face_frames_count is not None:
                        person['frames_evaluated'] = max(int(face_frames_count), int(person.get('frames_evaluated') or 0))
                    if position is not None:
                        person['last_position'] = tuple(position)
                    if vector is not None:
                        person['vector'] = self._normalize(person['vector'] * .8 + vector * .2)
                        vecs = person.setdefault('vectors', deque([person['vector'].copy()], maxlen=6))
                        if min(float(np.dot(vector, v)) for v in vecs) < 0.90:
                            vecs.append(vector.copy())
                    if face_vector is not None:
                        fvecs = person.setdefault('face_vectors', deque(maxlen=6))
                        if not fvecs or min(float(np.dot(face_vector, fv)) for fv in fvecs) < 0.92:
                            fvecs.append(face_vector.copy())
                    return person['id']
                else:
                    self.local.pop(key, None)

            if vector is None and face_vector is None:
                return None

            currently_visible_tids = self.visible.get(camera_id, set())
            active_ids_in_camera = {
                self.local.get((camera_id, tid))
                for tid in currently_visible_tids
                if tid != key[1] and (camera_id, tid) in self.local
            }
            active_ids_in_camera.discard(None)

            candidates = []
            near_duplicates = []
            for person in self.people.values():
                if person['id'] in active_ids_in_camera:
                    continue

                previous = person['last_camera']
                elapsed = at - person['last_seen']
                if elapsed > self.retention_seconds or elapsed < -2.0:
                    continue

                face_sim = self._match_face_similarity(person, face_vector)
                body_sim = self._match_similarity(person, vector)
                has_both_faces = face_vector is not None and bool(person.get('face_vectors'))

                # Bloqueio estrito anti-colisão: se ambos têm rosto validado e divergem abaixo
                # do limiar de conflito, nunca unir duas pessoas parecidas na roupa.
                if has_both_faces and face_sim < self.face_conflict_threshold:
                    continue

                bonus = 0.0
                validated_count = len(person.get('face_vectors') or [])
                if face_sim >= self.face_confirm_threshold and validated_count >= 2:
                    bonus += 0.42
                elif face_sim >= self.face_confirm_threshold:
                    bonus += 0.30
                elif face_sim >= self.face_probable_threshold:
                    bonus += 0.16

                dist = None
                if previous == camera_id:
                    if elapsed < 0 or (elapsed <= 0.01 and person.get('last_track_id') != int(track_id)):
                        continue
                    recency = max(0.0, 1.0 - (elapsed / 900.0))
                    bonus += 0.22 * recency
                    if position is not None and person.get('last_position') is not None:
                        dx = position[0] - person['last_position'][0]
                        dy = position[1] - person['last_position'][1]
                        dist = (dx * dx + dy * dy) ** 0.5
                        if dist < 0.55:
                            bonus += 0.24 * (1.0 - dist / 0.55)
                else:
                    # Camada multicâmera (rotas explícitas + zonas de cobertura + tempo plausível)
                    route = self.routes.get((previous, camera_id)) if self.routes else None
                    if route is not None:
                        if face_sim < self.face_confirm_threshold and not (route[0] <= elapsed <= route[1]):
                            continue
                        if route[0] > 0 and any(self.local.get((previous, tid)) == person['id']
                                                for tid in self.visible.get(previous, set())):
                            continue
                    elif self.routes and not self.allow_unlisted_routes and face_sim < self.face_confirm_threshold:
                        continue
                    else:
                        prev_zone = self.zones.get(previous)
                        curr_zone = self.zones.get(camera_id)
                        same_zone = bool(prev_zone and curr_zone and prev_zone == curr_zone)
                        active_elsewhere = any(
                            self.local.get((previous, tid)) == person['id']
                            for tid in self.visible.get(previous, set())
                        )
                        if active_elsewhere and not same_zone:
                            # Impossível aparecer simultaneamente em duas zonas separadas
                            continue
                        min_travel = 0.0 if same_zone else 0.8
                        if elapsed < min_travel and face_sim < self.face_confirm_threshold:
                            continue
                        if elapsed < 300.0:
                            bonus += (0.12 if same_zone else 0.06) * max(0.0, 1.0 - elapsed / 300.0)

                face_component = (face_sim * 1.15) if face_sim >= self.face_probable_threshold else 0.0
                base_score = max(body_sim, face_component)
                effective_score = base_score + bonus
                if effective_score >= self.probable_threshold or face_sim >= self.face_probable_threshold:
                    candidates.append((effective_score, base_score, person, face_sim, dist, body_sim, has_both_faces))
                elif body_sim >= 0.30 or face_sim >= 0.26:
                    near_duplicates.append((effective_score, person))

            candidates.sort(key=lambda item: item[0], reverse=True)

            confident = False
            if candidates:
                top_effective, top_raw, top_person, top_fsim, top_dist, top_bsim, top_has_both_faces = candidates[0]
                is_same_cam = top_person['last_camera'] == camera_id
                is_ambiguous = (len(candidates) > 1 and (candidates[0][0] - candidates[1][0] < self.margin))
                close_same_cam = (
                    is_same_cam
                    and top_dist is not None
                    and top_dist < 0.25
                    and (at - top_person['last_seen']) <= 6.0
                )

                # Quando ambos os perfis têm rosto validado, exigir correspondência facial forte
                # ou rosto provável corroborado por vestuário / continuidade espacial imediata.
                face_pair_consistent = (
                    not top_has_both_faces
                    or top_fsim >= self.face_confirm_threshold
                    or (top_fsim >= self.face_probable_threshold and (top_bsim >= 0.28 or close_same_cam))
                    or (top_bsim >= 0.45 and top_fsim >= self.face_conflict_threshold)
                )

                if face_pair_consistent and top_effective >= self.threshold and not is_ambiguous:
                    confident = True
                elif face_pair_consistent and is_same_cam and not is_ambiguous and (
                    top_raw >= 0.34 or top_fsim >= self.face_probable_threshold or close_same_cam
                ):
                    # Recupera trilha na mesma câmera com coerência espacial/visual real
                    confident = True

            if confident:
                person = candidates[0][2]
                if vector is not None and person.get('vector') is not None:
                    person['vector'] = self._normalize(person['vector'] * .7 + vector * .3)
                    vecs = person.setdefault('vectors', deque([person['vector'].copy()], maxlen=6))
                    if min(float(np.dot(vector, v)) for v in vecs) < 0.90:
                        vecs.append(vector.copy())
                if face_vector is not None:
                    fvecs = person.setdefault('face_vectors', deque(maxlen=6))
                    if not fvecs or min(float(np.dot(face_vector, fv)) for fv in fvecs) < 0.92:
                        fvecs.append(face_vector.copy())
                person['frames_seen'] = person.get('frames_seen', 0) + 1
                if biometric_state and person.get('biometric_state') != 'CONFIRMED_IDENTITY':
                    person['biometric_state'] = biometric_state
                if face_frames_count is not None:
                    person['frames_evaluated'] = max(int(face_frames_count), int(person.get('frames_evaluated') or 0))
                kind = 'associated'
                self.pending.pop(key, None)
                self.pending_vectors.pop(key, None)
                self.pending_positions.pop(key, None)
                for other_tid in list(currently_visible_tids):
                    if other_tid != key[1] and self.local.get((camera_id, other_tid)) == person['id']:
                        self.local.pop((camera_id, other_tid), None)
            elif candidates:
                self.pending[key] = {'camera_id': camera_id, 'tracker_id': int(track_id),
                                     'timestamp': at, 'state': 'probable' if candidates[0][0] >= self.threshold else 'unresolved',
                                     'candidates': [{'global_id': p['id'], 'score': round(score, 3)}
                                                    for eff, score, p, _fs, _d, _bs, _hb in candidates[:3]]}
                if vector is not None:
                    self.pending_vectors[key] = vector.copy()
                self.pending_positions[key] = tuple(position) if position is not None else None
                return None
            else:
                if not allow_new:
                    return None
                identifier = f"P-{self.session_id}-{self.next_id:04d}"
                self.next_id += 1
                fvecs = deque(maxlen=6)
                if face_vector is not None:
                    fvecs.append(face_vector.copy())
                dup_target = near_duplicates[0][1]['id'] if near_duplicates else None
                initial_bio_state = biometric_state or ('PHOTO_CAPTURED' if has_face else 'PERSON_DETECTED')
                person = {'id': identifier, 'vector': vector.copy() if vector is not None else np.zeros(1024, dtype=np.float32),
                          'vectors': deque([vector.copy()], maxlen=6) if vector is not None else deque(maxlen=6),
                          'face_vectors': fvecs,
                          'has_face': bool(has_face),
                          'biometric_state': initial_bio_state,
                          'quality_score': float(quality_score) if quality_score is not None else None,
                          'frames_evaluated': int(face_frames_count or 0),
                          'match_score': None,
                          'match_threshold': self.face_confirm_threshold,
                          'authorized_person_id': None,
                          'authorized_name': None,
                          'is_duplicate_suspect': bool(dup_target),
                          'duplicate_of': dup_target,
                          'last_seen': at, 'first_seen': at,
                          'last_camera': camera_id, 'entered': False, 'visits': 0,
                          'frames_seen': 1,
                          'snapshot': snapshot if has_face else None,
                          'last_event': None, 'last_event_at': None,
                          'last_position': tuple(position) if position is not None else None}
                self.people[identifier] = person
                kind = 'first_detection'
                self.pending.pop(key, None)
                self.pending_vectors.pop(key, None)
                self.pending_positions.pop(key, None)

            person['last_seen'] = at
            person['last_camera'] = camera_id
            person['last_track_id'] = int(track_id)
            if snapshot and has_face:
                person['snapshot'] = snapshot
                person['has_face'] = True
            self.pending_vectors.pop(key, None)
            self.pending_positions.pop(key, None)
            if position is not None:
                person['last_position'] = tuple(position)
            self.local[key] = person['id']
            self.events.append({'global_id': person['id'], 'camera_id': camera_id,
                                'tracker_id': int(track_id), 'timestamp': at, 'type': kind})
            return person['id']

    def resolve(self, camera_id, track_id, global_id=None, at=None):
        at = time.time() if at is None else at
        key = (camera_id, int(track_id))
        with self.lock:
            pending = self.pending.get(key)
            if pending is None:
                raise ValueError('Trajetoria pendente nao encontrada')
            vector = self.pending_vectors.get(key)
            if vector is None:
                raise ValueError('Vetor visual indisponivel para revisao')
            if global_id is not None:
                if global_id not in {item['global_id'] for item in pending['candidates']}:
                    raise ValueError('ID nao consta entre os candidatos')
                person = self.people.get(global_id)
                if person is None:
                    raise ValueError('ID expirado')
                if any(tid != track_id and self.local.get((camera_id, tid)) == global_id
                       for tid in self.visible.get(camera_id, set())):
                    raise ValueError('ID ja esta ativo nesta camera')
                person['vector'] = self._normalize(person['vector'] * .6 + vector * .4)
                kind = 'review_associated'
            else:
                global_id = f"P-{self.session_id}-{self.next_id:04d}"
                self.next_id += 1
                person = {'id': global_id, 'vector': vector.copy(), 'last_seen': at, 'first_seen': at,
                          'last_camera': camera_id, 'entered': False, 'visits': 0,
                          'has_face': False,
                          'last_event': None, 'last_event_at': None,
                          'last_position': self.pending_positions.get(key)}
                self.people[global_id] = person
                kind = 'review_new_person'
            person['last_seen'] = at
            person['last_camera'] = camera_id
            self.local[key] = global_id
            self.pending.pop(key, None)
            self.pending_vectors.pop(key, None)
            self.pending_positions.pop(key, None)
            self.events.append({'global_id': global_id, 'camera_id': camera_id,
                                'tracker_id': int(track_id), 'timestamp': at, 'type': kind})
            return global_id

    def passage(self, global_id, camera_id, event_type, at=None):
        if global_id is None:
            return False
        at = time.time() if at is None else at
        with self.lock:
            person = self.people.get(global_id)
            if person is None:
                return False
            previous = person['last_event']
            if previous and previous != event_type and at - person['last_event_at'] < self.reversal_guard_seconds:
                self.events.append({'global_id': global_id, 'camera_id': camera_id,
                                    'timestamp': at, 'type': 'rapid_reversal', 'counted': False})
                return False
            accepted = not (previous == event_type and person['last_event_at'] is not None
                            and at - person['last_event_at'] < self.duplicate_window_seconds)
            if event_type == 'ENTRY':
                if accepted:
                    person['entered'] = True
                    person['visits'] += 1
                    self.session_entries += 1
                    self.occupancy += 1
            else:
                if accepted:
                    person['entered'] = False
                    self.session_exits += 1
                    self.occupancy = max(0, self.occupancy - 1)
            if accepted:
                person['last_event'] = event_type
                person['last_event_at'] = at
            else:
                self.duplicates_avoided += 1
            self.events.append({'global_id': global_id, 'camera_id': camera_id,
                                'timestamp': at, 'type': event_type.lower(), 'counted': accepted})
            return accepted

    def get_people(self, at=None):
        with self.lock:
            self._expire(time.time() if at is None else at)
            people_list = []
            for p in sorted(self.people.values(), key=lambda item: item['last_seen'], reverse=True):
                # "Pessoas salvas" só lista quem tem rosto humano confirmado pelo YuNet
                # (olhos, nariz e boca) e foto salva. Passagens sem rosto continuam
                # contando no fluxo e no histórico; só não viram um perfil.
                has_verified_face = bool(p.get('has_face')) and bool(p.get('snapshot'))
                if not has_verified_face:
                    continue
                person_id = p['id']
                history = [e for e in self.events if e.get('global_id') == person_id][-10:]
                people_list.append({
                    'id': person_id,
                    'first_seen': p.get('first_seen', p['last_seen']),
                    'last_seen': p['last_seen'],
                    'last_camera': p['last_camera'],
                    'entered': p['entered'],
                    'visits': p['visits'],
                    'has_face': bool(p.get('has_face')),
                    'biometric_state': p.get('biometric_state') or ('PHOTO_CAPTURED' if p.get('has_face') else 'PERSON_DETECTED'),
                    'quality_score': p.get('quality_score'),
                    'match_score': p.get('match_score'),
                    'match_threshold': p.get('match_threshold', self.face_confirm_threshold),
                    'frames_evaluated': p.get('frames_evaluated', 0),
                    'authorized_person_id': p.get('authorized_person_id'),
                    'authorized_name': p.get('authorized_name'),
                    'is_duplicate_suspect': bool(p.get('is_duplicate_suspect')),
                    'duplicate_of': p.get('duplicate_of'),
                    'last_event': p.get('last_event'),
                    'last_event_at': p.get('last_event_at'),
                    'lastSnapshot': p.get('snapshot') if p.get('has_face') else None,
                    'last_snapshot': p.get('snapshot') if p.get('has_face') else None,
                    'hasSnapshot': bool(p.get('snapshot')) and bool(p.get('has_face')),
                    'hasEmbedding': p.get('vector') is not None,
                    'embeddingDim': len(p.get('vector')) if p.get('vector') is not None else 0,
                    'events_count': len(history),
                    'history': history,
                })
            return people_list

    def snapshot(self):
        with self.lock:
            self._expire(time.time())
            confirmed = [
                p for p in self.people.values()
                if p['visits'] > 0 or p['entered'] or (p.get('has_face') and p.get('snapshot'))
            ]
            current_visible_ids = set()
            for cam_id, tids in self.visible.items():
                for tid in tids:
                    gid = self.local.get((cam_id, tid))
                    if gid:
                        current_visible_ids.add(gid)
            unique_count = max(len(confirmed), len(current_visible_ids))

            return {'unique_people': unique_count,
                    'active_ids': len(current_visible_ids) if current_visible_ids else len(confirmed),
                    'session_entries': self.session_entries,
                    'session_exits': self.session_exits,
                    'estimated_occupancy': max(self.occupancy, len(current_visible_ids)),
                    'duplicates_avoided': self.duplicates_avoided,
                    'unresolved_tracks': len(self.pending),
                    'uncertain_associations': [item for item in self.pending.values()
                                               if item.get('reason') == 'line_crossing_pending'][:100],
                    'review_events': [event for event in reversed(self.events)
                                      if event['type'] == 'rapid_reversal'][:50],
                    'events': list(reversed(self.events))[:100],
                    'people': self.get_people()[:100],
                    'retention_seconds': self.retention_seconds}

    def remove_person(self, global_id):
        with self.lock:
            removed = global_id in self.people
            self.people.pop(global_id, None)
            self.local = {k: v for k, v in self.local.items() if v != global_id}
            self.events = deque([e for e in self.events if e.get('global_id') != global_id], maxlen=2000)
            return removed

    def release_camera(self, camera_id):
        with self.lock:
            self.local = {key: identifier for key, identifier in self.local.items()
                          if key[0] != camera_id}
            self.pending = {key: value for key, value in self.pending.items()
                            if key[0] != camera_id}
            self.pending_vectors = {key: value for key, value in self.pending_vectors.items()
                                    if key[0] != camera_id}
            self.pending_positions = {key: value for key, value in self.pending_positions.items()
                                      if key[0] != camera_id}
            self.visible.pop(camera_id, None)

    def _expire(self, at):
        expired = {identifier for identifier, p in self.people.items()
                   if at - p['last_seen'] > self.retention_seconds}
        for identifier in expired:
            del self.people[identifier]
        self.local = {key: identifier for key, identifier in self.local.items()
                      if identifier not in expired}
        self.pending = {key: value for key, value in self.pending.items()
                        if at - value['timestamp'] <= min(self.retention_seconds, 120)}
        self.pending_vectors = {key: value for key, value in self.pending_vectors.items()
                                if key in self.pending}
        self.pending_positions = {key: value for key, value in self.pending_positions.items()
                                  if key in self.pending}
        while self.events and at - self.events[0]['timestamp'] > self.retention_seconds:
            self.events.popleft()

    @staticmethod
    def _normalize(vector):
        norm = np.linalg.norm(vector)
        return vector / norm if norm else vector


def routes_from_env():
    """UEFLUX_ROUTES: cam-a>cam-b:min:max,cam-b>cam-c:min:max."""
    routes = {}
    for item in filter(None, os.getenv('UEFLUX_ROUTES', '').split(',')):
        pair, minimum, maximum = item.split(':')
        source, target = pair.split('>')
        low, high = float(minimum), float(maximum)
        if low < 0 or high <= low:
            raise ValueError('Invalid UEFLUX_ROUTES interval')
        routes[(source, target)] = (low, high)
    return routes


def zones_from_env():
    """UEFLUX_CAMERA_ZONES: cam-porta-1:hall,cam-porta-2:hall,cam-porta-3:corridor."""
    zones = {}
    for item in filter(None, os.getenv('UEFLUX_CAMERA_ZONES', '').split(',')):
        if ':' not in item:
            continue
        cam_id, zone = item.split(':', 1)
        cam_id = cam_id.strip()
        zone = zone.strip()
        if cam_id and zone:
            zones[cam_id] = zone
    return zones


def tracker_from_env():
    raw_threshold = float(os.getenv('UEFLUX_MATCH_THRESHOLD', '0.48'))
    raw_probable = float(os.getenv('UEFLUX_PROBABLE_THRESHOLD', '0.36'))
    allow_unlisted = os.getenv('UEFLUX_ALLOW_UNLISTED_ROUTES', '1').strip().lower() in ('1', 'true', 'yes')
    return GlobalTracker(
        routes=routes_from_env(),
        zones=zones_from_env(),
        allow_unlisted_routes=allow_unlisted,
        threshold=min(raw_threshold, 0.50),
        margin=float(os.getenv('UEFLUX_MATCH_MARGIN', '0.02')),
        retention_seconds=int(os.getenv('UEFLUX_ID_RETENTION_SECONDS', '3600')),
        probable_threshold=min(raw_probable, 0.38),
        reversal_guard_seconds=float(os.getenv('UEFLUX_REVERSAL_GUARD_SECONDS', '5')),
        duplicate_window_seconds=float(os.getenv('UEFLUX_DUPLICATE_WINDOW_SECONDS', '15')),
        face_confirm_threshold=float(os.getenv('UEFLUX_FACE_CONFIRM_THRESHOLD', '0.42')),
        face_probable_threshold=float(os.getenv('UEFLUX_FACE_PROBABLE_THRESHOLD', '0.32')),
        face_conflict_threshold=float(os.getenv('UEFLUX_FACE_CONFLICT_THRESHOLD', '0.22')),
    )
