"""Regras de passagem de uma linha de contagem (portal), sem dependência de vídeo.

O portal tem duas linhas: "entrada" e "confirmação". Atravessar da linha de
entrada até a de confirmação é o sentido direto; o caminho inverso é o sentido
reverso. Cada sentido é avaliado por um DirectionalGate (armar -> cruzar ->
confirmar), que já funciona como histerese: ficar parado sobre uma linha, ou
oscilar em cima dela, não completa o percurso entre as duas linhas.

Esta classe acrescenta:
- ativar/desativar a linha sem parar o rastreamento;
- modo (só entrada, só saída, bidirecional) e inversão do sentido;
- uma pessoa que sai e volta com o mesmo track gera as duas passagens;
- proteção contra reversão imediata (ida e volta em poucos quadros).
"""
from dataclasses import dataclass, field
from typing import List, Optional, Sequence

from app.vision.portal_counter import DirectionalGate, DEFAULT_ENTRY, DEFAULT_CONFIRM, validate_lines

MODES = ("ENTRY_ONLY", "EXIT_ONLY", "BIDIRECTIONAL")


@dataclass
class LineConfig:
    entry_line: Sequence[Sequence[float]] = field(default_factory=lambda: [list(p) for p in DEFAULT_ENTRY])
    confirmation_line: Sequence[Sequence[float]] = field(default_factory=lambda: [list(p) for p in DEFAULT_CONFIRM])
    enabled: bool = True
    mode: str = "BIDIRECTIONAL"
    invert_direction: bool = False
    line_id: Optional[str] = None
    event_id: Optional[str] = None
    portal_name: Optional[str] = None
    version: int = 0

    def __post_init__(self):
        if self.mode not in MODES:
            raise ValueError(f"Modo inválido: {self.mode}")
        self.entry_line = [[float(c) for c in p] for p in self.entry_line]
        self.confirmation_line = [[float(c) for c in p] for p in self.confirmation_line]
        validate_lines(self.entry_line, self.confirmation_line)

    @classmethod
    def from_dict(cls, data: dict, fallback: Optional["LineConfig"] = None) -> "LineConfig":
        base = fallback or cls()
        return cls(
            entry_line=data.get("entry_line") or base.entry_line,
            confirmation_line=data.get("confirmation_line") or base.confirmation_line,
            enabled=bool(data.get("enabled", base.enabled)),
            mode=data.get("mode") or base.mode,
            invert_direction=bool(data.get("invert_direction", base.invert_direction)),
            line_id=data.get("line_id", base.line_id),
            event_id=data.get("event_id", base.event_id),
            portal_name=data.get("portal_name", base.portal_name),
            version=int(data.get("version") or 0),
        )

    def to_dict(self) -> dict:
        return {
            "entry_line": [list(p) for p in self.entry_line],
            "confirmation_line": [list(p) for p in self.confirmation_line],
            "enabled": self.enabled, "mode": self.mode, "invert_direction": self.invert_direction,
            "line_id": self.line_id, "event_id": self.event_id, "portal_name": self.portal_name,
            "version": self.version,
        }

    def forward_type(self) -> str:
        return "EXIT" if self.invert_direction else "ENTRY"

    def reverse_type(self) -> str:
        return "ENTRY" if self.invert_direction else "EXIT"

    def counts(self, event_type: str) -> bool:
        return self.mode == "BIDIRECTIONAL" or self.mode == f"{event_type}_ONLY"


class PassageEvaluator:
    """Converte as posições dos pés de cada track em passagens ENTRY/EXIT."""

    def __init__(self, config: LineConfig, reversal_guard_frames: int = 15, expiration_frames: int = 180):
        self.reversal_guard_frames = reversal_guard_frames
        self.expiration_frames = expiration_frames
        self.last_passage = {}  # track_id -> (event_type, frame_index)
        self.suppressed = 0
        self.apply(config)

    def apply(self, config: LineConfig):
        """Troca a configuração. Geometria nova zera o estado dos tracks."""
        geometry_changed = (
            not hasattr(self, "config")
            or config.entry_line != self.config.entry_line
            or config.confirmation_line != self.config.confirmation_line
        )
        self.config = config
        if geometry_changed:
            self.forward = DirectionalGate(entry=config.entry_line, confirmation=config.confirmation_line,
                                           expiration_frames=self.expiration_frames)
            self.reverse = DirectionalGate(entry=config.confirmation_line, confirmation=config.entry_line,
                                           expiration_frames=self.expiration_frames)
            self.last_passage.clear()

    def update(self, track_id: int, foot, frame_index: int) -> List[str]:
        """Retorna as passagens geradas por este ponto (normalmente [] ou um item)."""
        if not self.config.enabled:
            return []
        track_id = int(track_id)
        results = []
        for gate, other, event_type in (
            (self.forward, self.reverse, self.config.forward_type()),
            (self.reverse, self.forward, self.config.reverse_type()),
        ):
            if not gate.update(track_id, foot, frame_index):
                continue
            # Concluiu um sentido: libera o sentido oposto para a próxima travessia
            # (sair e voltar com o mesmo track gera as duas passagens) e zera este,
            # para o mesmo sentido poder contar de novo depois de uma volta completa.
            other.tracks.pop(track_id, None)
            gate.tracks.pop(track_id, None)
            previous = self.last_passage.get(track_id)
            if previous and previous[0] != event_type and frame_index - previous[1] < self.reversal_guard_frames:
                self.suppressed += 1
                self.last_passage[track_id] = (event_type, frame_index)
                continue
            self.last_passage[track_id] = (event_type, frame_index)
            if self.config.counts(event_type):
                results.append(event_type)
        return results

    def expire(self, frame_index: int):
        self.forward.expire(frame_index)
        self.reverse.expire(frame_index)
        for tid, (_, at) in list(self.last_passage.items()):
            if frame_index - at > self.expiration_frames:
                del self.last_passage[tid]

    def counts(self, visible_ids):
        forward = self.forward.counts(visible_ids)
        reverse = self.reverse.counts(visible_ids)
        return {"armed": forward["armed"] + reverse["armed"], "crossed": forward["crossed"] + reverse["crossed"]}

    def track_state(self, track_id: int):
        """Estado do sentido direto (usado no rótulo desenhado no vídeo)."""
        return self.forward.tracks.get(int(track_id))
