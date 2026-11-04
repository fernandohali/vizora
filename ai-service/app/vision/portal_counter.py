"""Contador direcional independente do modelo de visão computacional."""
from dataclasses import dataclass
from typing import Dict


@dataclass
class TrackState:
    armed: bool = False
    crossed: bool = False
    counted: bool = False
    last_seen: int = 0


class DirectionalGate:
    def __init__(self, entry_y: float, confirm_y: float, margin: float = .008,
                 expiration_frames: int = 180):
        if not 0 <= confirm_y < entry_y <= 1:
            raise ValueError("A confirmação deve ficar acima da entrada")
        self.entry_y = entry_y
        self.confirm_y = confirm_y
        self.margin = margin
        self.expiration_frames = expiration_frames
        self.tracks: Dict[int, TrackState] = {}

    def update(self, tracker_id: int, foot_y: float, in_roi: bool, frame_index: int,
               in_approach: bool = False) -> bool:
        state = self.tracks.setdefault(tracker_id, TrackState())
        state.last_seen = frame_index
        if state.counted:
            return False
        if not in_roi and not in_approach:
            state.armed = False
            state.crossed = False
            return False
        if not state.armed:
            if in_approach and foot_y >= self.entry_y + self.margin:
                state.armed = True
            return False
        if not state.crossed:
            if in_roi and foot_y <= self.entry_y - self.margin:
                state.crossed = True
            return False
        if foot_y >= self.entry_y + self.margin:
            state.crossed = False
            return False
        if in_roi and foot_y <= self.confirm_y:
            state.counted = True
            return True
        return False

    def expire(self, frame_index: int) -> None:
        for track_id in list(self.tracks):
            if frame_index - self.tracks[track_id].last_seen > self.expiration_frames:
                del self.tracks[track_id]

    def counts(self, visible_ids: set[int]) -> dict:
        states = [state for tid, state in self.tracks.items() if tid in visible_ids]
        return {
            "armed": sum(s.armed and not s.crossed and not s.counted for s in states),
            "crossed": sum(s.crossed and not s.counted for s in states),
            "confirmed_visible": sum(s.counted for s in states),
        }
