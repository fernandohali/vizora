"""Testes executáveis com python -m unittest discover -s tests -v."""
import unittest
from app.vision.portal_counter import DirectionalGate


class TestDirectionalGate(unittest.TestCase):
    def setUp(self):
        self.g = DirectionalGate(entry_y=.78, confirm_y=.71)

    def update(self, tid, y, frame, inside=False, approach=False):
        return self.g.update(tid, y, inside, frame, approach)

    def test_entry_counts_once(self):
        self.assertFalse(self.update(1, .84, 0, approach=True))
        self.assertFalse(self.update(1, .80, 1, approach=True))
        self.assertFalse(self.update(1, .765, 2, inside=True))
        self.assertTrue(self.update(1, .70, 3, inside=True))
        self.assertFalse(self.update(1, .60, 4, inside=True))

    def test_return_does_not_count(self):
        for i, (y, roi, approach) in enumerate([
            (.84, False, True), (.76, True, False), (.74, True, False),
            (.80, False, True), (.86, False, True),
        ]):
            self.assertFalse(self.update(1, y, i, roi, approach))

    def test_reverse_does_not_count(self):
        for i, (y, roi, approach) in enumerate([
            (.66, True, False), (.72, True, False), (.76, True, False),
            (.82, False, True),
        ]):
            self.assertFalse(self.update(1, y, i, roi, approach))

    def test_passerby_does_not_count(self):
        for i, y in enumerate([.86, .84, .82, .85]):
            self.assertFalse(self.update(1, y, i, approach=True))

    def test_started_inside_does_not_count(self):
        for i, y in enumerate([.76, .74, .70]):
            self.assertFalse(self.update(1, y, i, inside=True))

    def test_two_people_count(self):
        for i, (y, inside, approach) in enumerate([
            (.83, False, True), (.76, True, False), (.70, True, False),
        ]):
            self.update(1, y, i, inside, approach)
            self.update(2, y, i, inside, approach)
        self.assertTrue(self.g.tracks[1].counted)
        self.assertTrue(self.g.tracks[2].counted)

    def test_outside_cannot_count(self):
        for i, y in enumerate([.86, .80, .75, .70]):
            self.assertFalse(self.update(1, y, i, approach=True))

    def test_old_tracks_expire(self):
        self.update(7, .85, 0, approach=True)
        self.g.expire(182)
        self.assertNotIn(7, self.g.tracks)


if __name__ == "__main__":
    unittest.main()
