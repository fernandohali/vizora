"""Geometria normalizada e contagem unidirecional para duas linhas editáveis."""
from dataclasses import dataclass
from math import hypot

DEFAULT_ENTRY = ((.408, .78), (.569, .78))
DEFAULT_CONFIRM = ((.43, .70), (.54, .70))
MARGIN = .004


def midpoint(line):
    return ((line[0][0] + line[1][0]) / 2, (line[0][1] + line[1][1]) / 2)


def cross(a, b, p):
    return (b[0]-a[0])*(p[1]-a[1]) - (b[1]-a[1])*(p[0]-a[0])


def signed_distance(line, point, toward):
    raw = cross(line[0], line[1], point)
    reference = cross(line[0], line[1], toward)
    length = hypot(line[1][0]-line[0][0], line[1][1]-line[0][1])
    return raw * (1 if reference > 0 else -1) / length


def segment_position(line, point):
    (ax, ay), (bx, by) = line
    length2 = (bx-ax)**2 + (by-ay)**2
    return ((point[0]-ax)*(bx-ax)+(point[1]-ay)*(by-ay))/length2


def within_quad(point, quad):
    signs = [cross(a, b, point) for a, b in zip(quad, quad[1:]+quad[:1])]
    return all(s >= -1e-6 for s in signs) or all(s <= 1e-6 for s in signs)


def validate_lines(entry, confirmation):
    lines = (entry, confirmation)
    for line in lines:
        if len(line) != 2 or any(len(p) != 2 or any(not 0 <= c <= 1 for c in p) for p in line):
            raise ValueError("As linhas precisam de dois pontos [x,y] normalizados em 0..1")
        if hypot(line[1][0]-line[0][0], line[1][1]-line[0][1]) < .025:
            raise ValueError("As linhas estão curtas demais")
    if hypot(midpoint(entry)[0]-midpoint(confirmation)[0],
             midpoint(entry)[1]-midpoint(confirmation)[1]) < .025:
        raise ValueError("Afaste a linha de confirmação da entrada")
    if abs(cross(entry[0], entry[1], midpoint(confirmation))) < .0008:
        raise ValueError("As linhas não delimitam uma área de passagem")
    if abs(cross(confirmation[0], confirmation[1], midpoint(entry))) < .0008:
        raise ValueError("As linhas não delimitam uma área de passagem")
    quad = (entry[0], entry[1], confirmation[1], confirmation[0])
    sides = [cross(a, b, c) for a, b, c in zip(quad, quad[1:]+quad[:1], quad[2:]+quad[:2])]
    if not (all(s > 1e-5 for s in sides) or all(s < -1e-5 for s in sides)):
        raise ValueError("Linhas cruzadas: mantenha as extremidades esquerda e direita na mesma ordem")


@dataclass
class TrackState:
    armed: bool = False
    crossed: bool = False
    counted: bool = False
    last_seen: int = 0


class DirectionalGate:
    """Entrada -> confirmação; o movimento contrário nunca incrementa."""

    def __init__(self, entry=DEFAULT_ENTRY, confirmation=DEFAULT_CONFIRM, expiration_frames=180):
        self.entry = tuple(tuple(p) for p in entry)
        self.confirmation = tuple(tuple(p) for p in confirmation)
        validate_lines(self.entry, self.confirmation)
        self.quad = (self.entry[0], self.entry[1], self.confirmation[1], self.confirmation[0])
        self.tracks = {}
        self.expiration_frames = expiration_frames

    def update(self, track_id, foot, frame_index):
        foot = tuple(foot)
        state = self.tracks.setdefault(int(track_id), TrackState())
        state.last_seen = frame_index
        if state.counted:
            return False

        entry_d = signed_distance(self.entry, foot, midpoint(self.confirmation))
        confirm_d = -signed_distance(self.confirmation, foot, midpoint(self.entry))
        lateral_start = segment_position(self.entry, foot)
        lateral_end = segment_position(self.confirmation, foot)
        inside = within_quad(foot, self.quad)
        approaching = (-.10 <= entry_d <= -MARGIN
                       and .02 <= lateral_start <= .98)

        if not state.armed:
            if approaching:
                state.armed = True
            return False

        if entry_d < -MARGIN and state.crossed:
            state.crossed = False  # Retornou antes da confirmação.
            return False

        if not state.crossed:
            if inside and entry_d >= MARGIN:
                state.crossed = True
            return False

        if (entry_d >= MARGIN and confirm_d >= -.05
                and confirm_d <= -MARGIN and -.05 <= lateral_end <= 1.05):
            state.counted = True
            return True

        if not inside and not approaching and confirm_d < -.04:
            state.crossed = False
            state.armed = False
        return False

    def expire(self, frame_index):
        for tid in list(self.tracks):
            if frame_index - self.tracks[tid].last_seen > self.expiration_frames:
                del self.tracks[tid]

    def counts(self, visible_ids):
        states = [s for tid, s in self.tracks.items() if tid in visible_ids]
        return {
            "armed": sum(s.armed and not s.crossed and not s.counted for s in states),
            "crossed": sum(s.crossed and not s.counted for s in states),
            "confirmed_visible": sum(s.counted for s in states),
        }
