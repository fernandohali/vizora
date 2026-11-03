"""Executar: python -m unittest discover -s tests -v (dentro de ai-service)."""
import unittest
from app.vision.portal_counter import DirectionalGate


class TestDirectionalGate(unittest.TestCase):
    def setUp(self):
        self.gate = DirectionalGate(entry_y=.75, confirm_y=.64, margin=.008)

    def path(self, points, track=1, inside=True):
        return [self.gate.update(track, y, inside, i) for i, y in enumerate(points)]

    def test_forward_counts_once(self):
        self.assertEqual(sum(self.path([.83, .78, .74, .70, .63, .60, .78, .61])), 1)

    def test_reverse_never_counts(self):
        self.assertEqual(sum(self.path([.60, .63, .70, .79, .84])), 0)

    def test_return_before_confirmation_does_not_count(self):
        self.assertEqual(sum(self.path([.84, .72, .69, .81, .75, .70, .82])), 0)

    def test_approach_without_crossing_does_not_count(self):
        self.assertEqual(sum(self.path([.86, .83, .78, .77, .80])), 0)

    def test_track_starting_inside_is_not_counted(self):
        self.assertEqual(sum(self.path([.70, .66, .62])), 0)

    def test_outside_roi_is_not_counted(self):
        self.assertFalse(self.gate.update(1, .83, False, 0))
        self.assertFalse(self.gate.update(1, .70, False, 1))
        self.assertFalse(self.gate.update(1, .60, True, 2))

    def test_two_people_counted_independently(self):
        for i, y in enumerate([.83, .70, .60]):
            self.assertFalse(self.gate.update(1, y, True, i)) if i != 2 else None
            self.gate.update(2, y, True, i)
        self.assertTrue(self.gate.update(1, .57, True, 3))
        self.assertFalse(self.gate.update(1, .55, True, 4))
        self.assertTrue(self.gate.tracks[2].counted or self.gate.tracks[2].crossed)

    def test_expiration(self):
        self.gate.update(123, .84, True, 0)
        self.gate.expire(200)
        self.assertNotIn(123, self.gate.tracks)


if __name__ == "__main__":
    unittest.main()
