"""Cenários de passagem pela linha de contagem — DADOS SIMULADOS.

As trajetórias abaixo são pontos sintéticos (posição normalizada dos pés,
um ponto por quadro). Validam a regra de contagem, não a detecção do YOLO.
A validação com vídeo gravado e câmeras reais é feita separadamente.

Execução dentro da pasta ai-service:
    python -m unittest discover -s tests -v
"""
import unittest

from app.vision.passage_rules import LineConfig, PassageEvaluator

# Portal padrão: linha de entrada em y=.78, confirmação em y=.70.
# Movimento para cima na imagem (y diminuindo) = sentido direto.
X = .485
ENTER = [(X, .86), (X, .82), (X, .77), (X, .74), (X, .71), (X, .68), (X, .64)]
LEAVE = list(reversed(ENTER))


def run(evaluator, track_id, points, start_frame=0):
    passages = []
    for i, point in enumerate(points):
        passages += evaluator.update(track_id, point, start_frame + i)
    return passages


class TestPassageScenarios(unittest.TestCase):
    def make(self, **kwargs):
        return PassageEvaluator(LineConfig(**kwargs))

    # Cenário 1
    def test_person_entering_registers_one_entry(self):
        self.assertEqual(run(self.make(), 1, ENTER), ["ENTRY"])

    # Cenário 2
    def test_person_leaving_registers_one_exit(self):
        self.assertEqual(run(self.make(), 1, LEAVE), ["EXIT"])

    # Cenário 3
    def test_person_standing_on_entry_line_never_counts(self):
        jitter = [(X + (.004 if i % 3 else -.003), .78 + (.012 if i % 2 else -.012)) for i in range(300)]
        self.assertEqual(run(self.make(), 1, [(X, .86), (X, .82)] + jitter), [])

    def test_person_standing_on_confirmation_line_counts_once(self):
        # Entra até a linha de confirmação e fica oscilando sobre ela.
        evaluator = self.make()
        approach = [(X, .86), (X, .82), (X, .77), (X, .74)]
        jitter = [(X, .70 + (.012 if i % 2 else -.012)) for i in range(300)]
        self.assertEqual(run(evaluator, 1, approach + jitter), ["ENTRY"])

    def test_person_standing_between_lines_never_counts(self):
        evaluator = self.make()
        loiter = [(X + .01 * ((i % 5) - 2), .74 + .01 * ((i % 3) - 1)) for i in range(300)]
        self.assertEqual(run(evaluator, 1, loiter), [])

    # Cenário 4
    def test_disabled_line_generates_nothing(self):
        evaluator = self.make(enabled=False)
        self.assertEqual(run(evaluator, 1, ENTER), [])
        self.assertEqual(run(evaluator, 2, LEAVE), [])

    def test_reenabling_line_counts_new_crossings(self):
        evaluator = self.make(enabled=False)
        run(evaluator, 1, ENTER)
        evaluator.apply(LineConfig(enabled=True))
        self.assertEqual(run(evaluator, 2, ENTER, start_frame=50), ["ENTRY"])

    # Cenário 8
    def test_exit_and_return_with_same_track_registers_both(self):
        evaluator = self.make()
        passages = run(evaluator, 7, ENTER)
        passages += run(evaluator, 7, LEAVE, start_frame=40)
        passages += run(evaluator, 7, ENTER, start_frame=80)
        self.assertEqual(passages, ["ENTRY", "EXIT", "ENTRY"])

    def test_exit_and_return_with_new_track_registers_both(self):
        evaluator = self.make()
        passages = run(evaluator, 7, LEAVE)
        passages += run(evaluator, 8, ENTER, start_frame=40)
        self.assertEqual(passages, ["EXIT", "ENTRY"])

    def test_immediate_reversal_is_suppressed(self):
        # Ida e volta completa em menos quadros que a proteção: provável erro de rastreamento.
        evaluator = PassageEvaluator(LineConfig(), reversal_guard_frames=30)
        fast = [(X, .86), (X, .74), (X, .64), (X, .74), (X, .86)]
        self.assertEqual(run(evaluator, 3, fast), ["ENTRY"])
        self.assertEqual(evaluator.suppressed, 1)

    # Direções e modos configuráveis
    def test_entry_only_mode_ignores_exits(self):
        evaluator = self.make(mode="ENTRY_ONLY")
        self.assertEqual(run(evaluator, 1, ENTER) + run(evaluator, 2, LEAVE), ["ENTRY"])

    def test_exit_only_mode_ignores_entries(self):
        evaluator = self.make(mode="EXIT_ONLY")
        self.assertEqual(run(evaluator, 1, ENTER) + run(evaluator, 2, LEAVE), ["EXIT"])

    def test_inverted_direction_swaps_meaning(self):
        evaluator = self.make(invert_direction=True)
        self.assertEqual(run(evaluator, 1, ENTER), ["EXIT"])
        self.assertEqual(run(evaluator, 2, LEAVE), ["ENTRY"])

    def test_passerby_outside_portal_not_counted(self):
        side = [(.25, y) for y in (.86, .80, .76, .72, .68, .64)]
        self.assertEqual(run(self.make(), 1, side), [])

    def test_short_detection_gap_still_counts(self):
        # Tolerância a pequenas interrupções: quadros faltando no meio do trajeto.
        gappy = [(X, .86), (X, .82), (X, .72), (X, .64)]
        self.assertEqual(run(self.make(), 1, gappy), ["ENTRY"])

    def test_geometry_change_resets_tracks_but_not_config(self):
        evaluator = self.make(mode="ENTRY_ONLY")
        run(evaluator, 1, ENTER[:3])
        evaluator.apply(LineConfig(entry_line=[[.40, .80], [.58, .80]], confirmation_line=[[.42, .70], [.56, .70]],
                                   mode="ENTRY_ONLY"))
        self.assertEqual(evaluator.forward.tracks, {})

    def test_invalid_mode_rejected(self):
        with self.assertRaises(ValueError):
            LineConfig(mode="SIDEWAYS")

    def test_config_round_trip(self):
        config = LineConfig(mode="EXIT_ONLY", invert_direction=True, line_id="abc", event_id="ev1", version=3)
        again = LineConfig.from_dict(config.to_dict())
        self.assertEqual(again.to_dict(), config.to_dict())


if __name__ == "__main__":
    unittest.main()
