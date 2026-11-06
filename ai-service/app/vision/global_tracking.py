"""Session-scoped, conservative multi-camera appearance association."""
import os
import threading
import time
import secrets
from collections import deque

import numpy as np


class AppearanceEncoder:
    """ImageNet visual features; replace weights with a calibrated ReID model for production."""

    def __init__(self):
        import torch
        from torchvision.models import resnet18, ResNet18_Weights

        weights = ResNet18_Weights.DEFAULT
        self.transform = weights.transforms()
        self.model = resnet18(weights=weights)
        self.model.fc = torch.nn.Identity()
        self.model.eval()
        self.torch = torch
        self.lock = threading.Lock()

    def encode(self, bgr, box):
        import cv2
        from PIL import Image

        x1, y1, x2, y2 = [int(v) for v in box]
        crop = bgr[max(0, y1):max(0, y2), max(0, x1):max(0, x2)]
        if crop.shape[0] < 32 or crop.shape[1] < 16:
            return None

        # 1. Color histogram in HSV (invariant to pose/geometry)
        hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
        hist = cv2.calcHist([hsv], [0, 1, 2], None, [8, 8, 8], [0, 180, 0, 256, 0, 256])
        hist_norm = cv2.normalize(hist, hist).flatten()

        # 2. Deep visual embedding from ResNet18
        image = Image.fromarray(crop[:, :, ::-1])
        with self.lock, self.torch.inference_mode():
            vector = self.model(self.transform(image).unsqueeze(0))[0].numpy()
        norm = np.linalg.norm(vector)
        if norm > 0:
            vector = vector / norm
        else:
            vector = np.zeros(512, dtype=np.float32)

        # 3. Concatenate normalized deep features and color features
        combined = np.concatenate([vector * 0.70, hist_norm * 0.30])
        c_norm = np.linalg.norm(combined)
        return combined / c_norm if c_norm > 0 else None


class GlobalTracker:
    def __init__(self, routes=None, threshold=0.50, margin=0.03, retention_seconds=3600,
                 probable_threshold=0.36, same_camera_seconds=3600, same_camera_distance=1.0,
                 reversal_guard_seconds=5):
        # Routes are directed camera pairs with minimum/maximum travel seconds.
        self.routes = routes or {}
        self.threshold = threshold
        self.margin = margin
        self.retention_seconds = retention_seconds
        self.probable_threshold = probable_threshold
        self.same_camera_seconds = same_camera_seconds
        self.same_camera_distance = same_camera_distance
        self.reversal_guard_seconds = reversal_guard_seconds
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

    def set_snapshot(self, global_id, snapshot_path):
        with self.lock:
            person = self.people.get(global_id)
            if person is not None and snapshot_path:
                person['snapshot'] = snapshot_path

    def get_snapshot(self, global_id):
        with self.lock:
            person = self.people.get(global_id)
            return person.get('snapshot') if person else None

    def _match_similarity(self, person, vector):
        vectors = person.get('vectors')
        if not vectors:
            return float(np.dot(vector, person['vector']))
        return max(float(np.dot(vector, v)) for v in vectors)

    def observe(self, camera_id, track_id, vector, at=None, position=None, snapshot=None):
        at = time.time() if at is None else at
        key = (camera_id, int(track_id))
        with self.lock:
            self._expire(at)
            if key in self.local:
                person = self.people.get(self.local[key])
                if person is not None:
                    person['last_seen'] = at
                    person['last_camera'] = camera_id
                    person['frames_seen'] = person.get('frames_seen', 0) + 1
                    if snapshot and not person.get('snapshot'):
                        person['snapshot'] = snapshot
                    if position is not None:
                        person['last_position'] = tuple(position)
                    if vector is not None:
                        person['vector'] = self._normalize(person['vector'] * .8 + vector * .2)
                        vecs = person.setdefault('vectors', deque([person['vector'].copy()], maxlen=5))
                        if min(float(np.dot(vector, v)) for v in vecs) < 0.90:
                            vecs.append(vector.copy())
                    return person['id']
                else:
                    self.local.pop(key, None)

            if vector is None:
                return None

            currently_visible_tids = self.visible.get(camera_id, set())
            active_ids_in_camera = {
                self.local.get((camera_id, tid))
                for tid in currently_visible_tids
                if tid != key[1] and (camera_id, tid) in self.local
            }
            active_ids_in_camera.discard(None)

            candidates = []
            for person in self.people.values():
                # A single physical person cannot occupy two bounding boxes simultaneously in the same camera
                if person['id'] in active_ids_in_camera:
                    continue

                previous = person['last_camera']
                elapsed = at - person['last_seen']
                if elapsed > self.retention_seconds or elapsed < -2.0:
                    continue

                bonus = 0.0
                if previous == camera_id:
                    if elapsed <= 0:
                        continue
                    # Same camera: strong prior that this is the same person who was just here
                    recency = max(0.0, 1.0 - (elapsed / 600.0))
                    bonus += 0.15 * recency
                    if position is not None and person.get('last_position') is not None:
                        dx = position[0] - person['last_position'][0]
                        dy = position[1] - person['last_position'][1]
                        dist = (dx * dx + dy * dy) ** 0.5
                        if dist < 0.40:
                            bonus += 0.20 * (1.0 - dist / 0.40)
                    if len(currently_visible_tids) <= 1:
                        bonus += 0.12
                else:
                    if self.routes:
                        route = self.routes.get((previous, camera_id))
                        if route is None or not (route[0] <= elapsed <= route[1]):
                            continue
                        if route[0] > 0 and any(self.local.get((previous, tid)) == person['id']
                                                for tid in self.visible.get(previous, set())):
                            continue

                score = self._match_similarity(person, vector)
                effective_score = score + bonus
                if effective_score >= self.probable_threshold:
                    candidates.append((effective_score, score, person))

            candidates.sort(key=lambda item: item[0], reverse=True)

            confident = False
            is_ambiguous = False
            if candidates:
                top_effective = candidates[0][0]
                is_ambiguous = (len(candidates) > 1 and (candidates[0][0] - candidates[1][0] < self.margin))

                if is_ambiguous and candidates[0][2]['last_camera'] != camera_id:
                    # Ambiguidade entre pessoas de câmeras diferentes: marca como pendente para revisão
                    confident = False
                elif top_effective >= self.threshold:
                    confident = True
                elif top_effective >= self.probable_threshold:
                    if not is_ambiguous or candidates[0][2]['last_camera'] == camera_id:
                        confident = True

            # Fallback for single person in room: if only 1 person detected and recent person exists in same camera
            if not confident and not is_ambiguous and len(candidates) == 0 and len(currently_visible_tids) <= 1:
                same_cam_people = [
                    p for p in self.people.values()
                    if p['last_camera'] == camera_id and (0 < at - p['last_seen'] < 900)
                    and p['id'] not in active_ids_in_camera
                ]
                if same_cam_people:
                    best_prev = max(same_cam_people, key=lambda p: self._match_similarity(p, vector))
                    raw_s = self._match_similarity(best_prev, vector)
                    if raw_s >= 0.28:
                        confident = True
                        candidates = [(raw_s + 0.25, raw_s, best_prev)]

            if confident:
                person = candidates[0][2]
                person['vector'] = self._normalize(person['vector'] * .7 + vector * .3)
                vecs = person.setdefault('vectors', deque([person['vector'].copy()], maxlen=5))
                if min(float(np.dot(vector, v)) for v in vecs) < 0.90:
                    vecs.append(vector.copy())
                person['frames_seen'] = person.get('frames_seen', 0) + 1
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
                                     'candidates': [{'global_id': p['id'], 'score': round(candidates[0][1], 3)}
                                                    for eff, score, p in candidates[:3]]}
                self.pending_vectors[key] = vector.copy()
                self.pending_positions[key] = tuple(position) if position is not None else None
                return None
            else:
                identifier = f"P-{self.session_id}-{self.next_id:04d}"
                self.next_id += 1
                person = {'id': identifier, 'vector': vector.copy(),
                          'vectors': deque([vector.copy()], maxlen=5),
                          'last_seen': at, 'first_seen': at,
                          'last_camera': camera_id, 'entered': False, 'visits': 0,
                          'frames_seen': 1,
                          'snapshot': snapshot,
                          'last_event': None, 'last_event_at': None,
                          'last_position': tuple(position) if position is not None else None}
                self.people[identifier] = person
                kind = 'first_detection'
                self.pending.pop(key, None)
                self.pending_vectors.pop(key, None)
                self.pending_positions.pop(key, None)

            person['last_seen'] = at
            person['last_camera'] = camera_id
            if snapshot and not person.get('snapshot'):
                person['snapshot'] = snapshot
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
            if event_type == 'ENTRY':
                accepted = person['last_event'] != 'ENTRY'
                if accepted:
                    person['entered'] = True
                    person['visits'] += 1
                    self.session_entries += 1
                    self.occupancy += 1
            else:
                accepted = person['last_event'] != 'EXIT'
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

    def get_people(self):
        with self.lock:
            self._expire(time.time())
            people_list = []
            for p in sorted(self.people.values(), key=lambda item: item['last_seen'], reverse=True):
                # Filter out fleeting detections: only include people with confirmed visits/events or entered,
                # or people with sustained detection (>= 6 frames)
                if p['visits'] == 0 and not p['entered'] and p.get('frames_seen', 0) < 6:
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
                    'last_event': p.get('last_event'),
                    'last_event_at': p.get('last_event_at'),
                    'lastSnapshot': p.get('snapshot'),
                    'last_snapshot': p.get('snapshot'),
                    'hasSnapshot': bool(p.get('snapshot')),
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
                if p['visits'] > 0 or p['entered'] or p.get('frames_seen', 0) >= 6
            ]
            current_visible_ids = set()
            for cam_id, tids in self.visible.items():
                for tid in tids:
                    gid = self.local.get((cam_id, tid))
                    if gid:
                        current_visible_ids.add(gid)
            unique_count = max(len(confirmed), len(current_visible_ids))
            if unique_count == 0 and len(confirmed) > 0:
                unique_count = len(confirmed)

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


def tracker_from_env():
    return GlobalTracker(
        routes=routes_from_env(),
        threshold=float(os.getenv('UEFLUX_MATCH_THRESHOLD', '0.68')),
        margin=float(os.getenv('UEFLUX_MATCH_MARGIN', '0.03')),
        retention_seconds=int(os.getenv('UEFLUX_ID_RETENTION_SECONDS', '3600')),
        probable_threshold=float(os.getenv('UEFLUX_PROBABLE_THRESHOLD', '0.55')),
        reversal_guard_seconds=float(os.getenv('UEFLUX_REVERSAL_GUARD_SECONDS', '5')),
    )
