"""Testes do editor de linhas e da contagem (sem dependências de vídeo).

Execução dentro da pasta ai-service:
    python -m unittest discover -s tests -v
"""
import unittest

from app.vision.portal_counter import (
    DEFAULT_ENTRY, DEFAULT_CONFIRM, DirectionalGate, validate_lines,
)


class TestDirectionalGate(unittest.TestCase):
    def setUp(self):
        self.gate = DirectionalGate(DEFAULT_ENTRY, DEFAULT_CONFIRM)

    def path(self, tid, points):
        return [self.gate.update(tid, point, i) for i, point in enumerate(points)]

    def test_entry_counts_only_once(self):
        events = self.path(1, [(.485, .84), (.485, .76), (.485, .72),
                               (.485, .68), (.485, .64), (.485, .82)])
        self.assertEqual(sum(events), 1)

    def test_reverse_never_counts(self):
        self.assertEqual(sum(self.path(1, [(.485, .65), (.485, .70),
                                           (.485, .76), (.485, .84)])), 0)

    def test_reverse_gate_counts_exit(self):
        reverse = DirectionalGate(DEFAULT_CONFIRM, DEFAULT_ENTRY)
        points = [(.485, .65), (.485, .72), (.485, .85)]
        self.assertEqual(sum(reverse.update(1, point, i) for i, point in enumerate(points)), 1)

    def test_return_before_confirmation_is_ignored(self):
        self.assertEqual(sum(self.path(1, [(.485, .85), (.485, .76),
                                           (.485, .74), (.485, .83)])), 0)

    def test_passerby_outside_gate_not_counted(self):
        self.assertEqual(sum(self.path(1, [(.25, .85), (.25, .77),
                                           (.25, .70), (.25, .65)])), 0)

    def test_person_starting_inside_does_not_count(self):
        self.assertEqual(sum(self.path(1, [(.485, .72), (.485, .70),
                                           (.485, .68)])), 0)

    def test_person_first_detected_just_after_entry_counts(self):
        self.assertEqual(sum(self.path(2, [(.485, .75), (.485, .68)])), 1)

    def test_two_independent_tracks(self):
        points = [(.485, .85), (.485, .75), (.485, .68)]
        self.assertEqual(sum(self.path(10, points)), 1)
        self.assertEqual(sum(self.path(11, points)), 1)

    def test_inclined_lines(self):
        gate = DirectionalGate(
            [[.4, .80], [.6, .76]],
            [[.43, .72], [.57, .68]],
        )
        pts = [(.50, .85), (.50, .76), (.50, .73), (.50, .67)]
        self.assertEqual(sum(gate.update(99, p, i) for i, p in enumerate(pts)), 1)

    def test_entry_and_confirmation_between_sampled_frames(self):
        self.assertEqual(sum(self.path(21, [(.485, .84), (.485, .64)])), 1)

    def test_skipped_approach_band_still_counts_tracked_crossing(self):
        self.assertEqual(sum(self.path(23, [(.485, .92), (.485, .74), (.485, .64)])), 1)

    def test_large_tracking_jump_does_not_count(self):
        self.assertEqual(sum(self.path(22, [(.485, .84), (.485, .48)])), 0)

    def test_too_short_line_is_invalid(self):
        with self.assertRaises(ValueError):
            validate_lines([[.4,.8],[.401,.8]], DEFAULT_CONFIRM)

    def test_crossed_lines_are_invalid(self):
        with self.assertRaises(ValueError):
            validate_lines(DEFAULT_ENTRY, [[.54,.70],[.43,.70]])

    def test_three_people_entering_side_by_side(self):
        # 3 people entering together: left, center, right
        p_left = [(.38, .84), (.38, .74), (.38, .66)]
        p_mid = [(.48, .84), (.48, .74), (.48, .66)]
        p_right = [(.58, .84), (.58, .74), (.58, .66)]
        self.assertEqual(sum(self.path(31, p_left)), 1)
        self.assertEqual(sum(self.path(32, p_mid)), 1)
        self.assertEqual(sum(self.path(33, p_right)), 1)

    def test_three_people_entering_with_doormat_spawn(self):
        # 3 people where 2 appear on the doorway mat due to initial occlusion
        p1 = [(.48, .84), (.48, .75), (.48, .67)]
        p2 = [(.44, .75), (.44, .67)]
        p3 = [(.52, .76), (.52, .68)]
        self.assertEqual(sum(self.path(41, p1)), 1)
        self.assertEqual(sum(self.path(42, p2)), 1)
        self.assertEqual(sum(self.path(43, p3)), 1)

    def test_backward_jitter_inside_portal_still_counts(self):
        # Tremor normal da deteccao: o pe "volta" alguns pixels no meio do portal.
        # Antes isso desarmava o track e a passagem real era perdida.
        pts = [(.485, .84), (.485, .80), (.485, .76), (.485, .74), (.485, .765),
               (.485, .73), (.485, .755), (.485, .71), (.485, .69), (.485, .66)]
        self.assertEqual(sum(self.path(51, pts)), 1)

    def test_leaving_and_reentering_requires_new_entry_crossing(self):
        # Entra ate o meio, sai claramente e volta: conta uma unica vez.
        pts = [(.485, .84), (.485, .76), (.485, .74), (.485, .84), (.485, .86),
               (.485, .80), (.485, .76), (.485, .72), (.485, .66)]
        self.assertEqual(sum(self.path(52, pts)), 1)

    def test_large_jump_does_not_crash(self):
        # Troca de ID no rastreador: o pé do mesmo track "salta" mais de 35% da tela.
        # Antes isso gerava UnboundLocalError e a câmera parava de processar.
        # Já cruzou a entrada e o pé salta para além da confirmação.
        pts = [(.485, .84), (.485, .76), (.485, .30)]
        self.path(53, pts)  # não pode lançar exceção

    def test_old_track_expires(self):
        self.gate.update(13, (.48, .85), 0)
        self.gate.expire(181)
        self.assertNotIn(13, self.gate.tracks)


if __name__ == "__main__":
    unittest.main()
