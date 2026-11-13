"""Geometria normalizada e contagem unidirecional para duas linhas editáveis."""
from dataclasses import dataclass
from math import hypot

DEFAULT_ENTRY = ((.408, .78), (.569, .78))
DEFAULT_CONFIRM = ((.43, .70), (.54, .70))
MARGIN = .004
# Quanto o pé precisa voltar para fora da linha de entrada para desfazer o cruzamento.
RETREAT_MARGIN = .03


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
    last_foot: tuple | None = None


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
        previous = state.last_foot
        state.last_foot = foot
        if state.counted:
            return False

        entry_d = signed_distance(self.entry, foot, midpoint(self.confirmation))
        confirm_d = -signed_distance(self.confirmation, foot, midpoint(self.entry))
        lateral_start = segment_position(self.entry, foot)
        lateral_end = segment_position(self.confirmation, foot)
        inside = within_quad(foot, self.quad)
        within_lateral = (-0.35 <= lateral_start <= 1.35 or -0.35 <= lateral_end <= 1.35)

        # Recuo com histerese: só desfaz o "cruzou" quando o pé volta CLARAMENTE para
        # fora da linha de entrada. Antes, qualquer passo de 1,5% para trás (tremor
        # normal da caixa/máscara do YOLO) desarmava o track no meio do portal e ele
        # nunca mais podia ser contado, perdendo a maioria das passagens reais.
        # Voltar para fora e retornar continua exigindo cruzar a entrada de novo.
        if state.crossed and entry_d < -RETREAT_MARGIN:
            state.crossed = False

        crossed_entry = False
        crossed_confirmation = False
        # Calculadas sempre que há posição anterior: as regras de avanço lá embaixo
        # usam estes valores mesmo quando o pé "salta" (troca de ID no rastreador).
        prev_entry_d = prev_confirm_d = None
        if previous is not None:
            prev_entry_d = signed_distance(self.entry, previous, midpoint(self.confirmation))
            prev_confirm_d = -signed_distance(self.confirmation, previous, midpoint(self.entry))
        if previous is not None and hypot(foot[0]-previous[0], foot[1]-previous[1]) <= .35:
            if prev_entry_d <= MARGIN and entry_d >= -MARGIN:
                progress = -prev_entry_d / max(1e-6, (entry_d - prev_entry_d))
                intersection = (previous[0] + progress * (foot[0]-previous[0]),
                                previous[1] + progress * (foot[1]-previous[1]))
                crossed_entry = -0.30 <= segment_position(self.entry, intersection) <= 1.30
            if prev_confirm_d <= MARGIN and confirm_d >= -MARGIN:
                progress = -prev_confirm_d / max(1e-6, (confirm_d - prev_confirm_d))
                intersection = (previous[0] + progress * (foot[0]-previous[0]),
                                previous[1] + progress * (foot[1]-previous[1]))
                crossed_confirmation = -0.60 <= segment_position(self.confirmation, intersection) <= 1.60

        # Approaching from outside
        approaching = (-0.20 <= entry_d <= MARGIN and -0.30 <= lateral_start <= 1.30)

        # Doorway spawn: first detected at/near entrance, before the middle of the corridor
        # This guarantees people in groups of 3 (who enter simultaneously and may be first detected on the doormat) are armed
        doorway_spawn = (previous is None and (-0.05 <= entry_d)
                         and (confirm_d <= -MARGIN) and (entry_d <= -confirm_d)
                         and within_lateral)

        if not state.armed:
            if approaching or crossed_entry or doorway_spawn:
                state.armed = True
                if crossed_entry:
                    state.crossed = True
            else:
                return False

        if not state.crossed:
            if (inside and entry_d >= -MARGIN) or crossed_entry:
                state.crossed = True
            elif doorway_spawn and previous is not None and entry_d > prev_entry_d + 0.005:
                state.crossed = True
            else:
                return False

        # Confirmation condition: must be armed and crossed, reaching confirmation line into room with forward movement
        if (confirm_d >= -MARGIN or crossed_confirmation) and (-0.60 <= lateral_end <= 1.60):
            if crossed_confirmation or (previous is not None and confirm_d > prev_confirm_d + 0.006):
                state.counted = True
                return True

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
