"""Regras puras de contagem por passagem, sem dependências de vídeo ou modelo IA.

As coordenadas são frações [0,1] da altura do frame. y cresce para baixo.
"""
from dataclasses import dataclass
from typing import Dict


@dataclass
class TrackState:
    armed: bool = False
    crossed: bool = False
    counted: bool = False
    last_seen: int = 0


class DirectionalGate:
    """Conta uma única entrada por ID após passar por duas faixas na direção correta."""

    def __init__(self, entry_y: float, confirm_y: float, margin: float = .008,
                 expiration_frames: int = 180):
        if not 0 <= confirm_y < entry_y <= 1:
            raise ValueError("confirmação deve ficar acima da entrada")
        self.entry_y = entry_y
        self.confirm_y = confirm_y
        self.margin = margin
        self.expiration_frames = expiration_frames
        self.tracks: Dict[int, TrackState] = {}

    def update(self, tracker_id: int, foot_y: float, in_roi: bool, frame_index: int) -> bool:
        state = self.tracks.setdefault(tracker_id, TrackState())
        state.last_seen = frame_index
        if state.counted:
            return False
        if not in_roi:
            # Um cruzamento só pode ser validado enquanto o mesmo ID está na ROI.
            state.crossed = False
            state.armed = False
            return False

        if not state.armed:
            if foot_y >= self.entry_y + self.margin:
                state.armed = True
            return False

        if not state.crossed:
            if foot_y <= self.entry_y - self.margin:
                state.crossed = True
            return False

        if foot_y >= self.entry_y + self.margin:
            # A pessoa voltou antes de chegar à linha amarela.
            state.crossed = False
            return False

        if foot_y <= self.confirm_y + self.margin:
            state.counted = True
            return True
        return False

    def expire(self, frame_index: int) -> None:
        for track_id in list(self.tracks):
            if frame_index - self.tracks[track_id].last_seen > self.expiration_frames:
                del self.tracks[track_id]

    def counts(self, visible_ids: set[int]) -> dict:
        visible = [state for tid, state in self.tracks.items() if tid in visible_ids]
        return {
            "armed": sum(state.armed and not state.crossed and not state.counted for state in visible),
            "crossed": sum(state.crossed and not state.counted for state in visible),
            "confirmed_visible": sum(state.counted for state in visible),
        }
