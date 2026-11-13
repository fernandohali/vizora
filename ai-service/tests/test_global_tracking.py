import unittest
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.vision.global_tracking import GlobalTracker


class GlobalTrackingTests(unittest.TestCase):
    def setUp(self):
        self.tracker = GlobalTracker(routes={('a', 'b'): (2, 30), ('b', 'c'): (2, 30)},
                                     threshold=.9, margin=.05)
        self.alice = np.array([1., 0., 0.])
        self.bob = np.array([0., 1., 0.])

    def test_three_cameras_one_person_and_one_entry(self):
        identifier = self.tracker.observe('a', 15, self.alice, at=100)
        self.assertEqual(identifier, self.tracker.observe('b', 8, self.alice, at=110))
        self.assertEqual(identifier, self.tracker.observe('c', 24, self.alice, at=120))
        self.assertTrue(self.tracker.passage(identifier, 'a', 'ENTRY', at=101))
        self.assertFalse(self.tracker.passage(identifier, 'b', 'ENTRY', at=111))
        self.assertTrue(self.tracker.passage(identifier, 'c', 'EXIT', at=121))

    def test_impossible_route_and_different_appearance_get_new_id(self):
        first = self.tracker.observe('a', 1, self.alice, at=100)
        self.assertNotEqual(first, self.tracker.observe('b', 2, self.alice, at=101))
        self.assertNotEqual(first, self.tracker.observe('b', 3, self.bob, at=110))

    def test_ambiguous_match_does_not_merge(self):
        first = self.tracker.observe('a', 1, self.alice, at=100)
        second = self.tracker.observe('a', 2, self.alice, at=100)
        third = self.tracker.observe('b', 3, self.alice, at=110)
        self.assertNotIn(third, (first, second))

    def test_initial_exit_is_counted_once(self):
        identifier = self.tracker.observe('a', 1, self.alice, at=100)
        self.assertTrue(self.tracker.passage(identifier, 'a', 'EXIT', at=101))
        self.assertFalse(self.tracker.passage(identifier, 'a', 'EXIT', at=102))

    def test_same_camera_track_loss_recovers_identity(self):
        first = self.tracker.observe('a', 1, self.alice, at=100, position=(.4, .5))
        self.tracker.set_visible('a', {2})
        self.assertEqual(first, self.tracker.observe('a', 2, self.alice, at=103, position=(.43, .51)))
        self.assertTrue(self.tracker.passage(first, 'a', 'ENTRY', at=104))
        self.assertFalse(self.tracker.passage(first, 'a', 'ENTRY', at=105))
        self.assertEqual(self.tracker.duplicates_avoided, 1)

    def test_same_direction_after_window_counts_again(self):
        # Pessoas parecidas podem receber o mesmo ID: duas entradas separadas por
        # mais que a janela de duplicidade sao passagens diferentes.
        identifier = self.tracker.observe('a', 1, self.alice, at=100)
        self.assertTrue(self.tracker.passage(identifier, 'a', 'ENTRY', at=101))
        self.assertFalse(self.tracker.passage(identifier, 'a', 'ENTRY', at=110))
        self.assertTrue(self.tracker.passage(identifier, 'a', 'ENTRY', at=140))

    def test_simultaneous_tracks_cannot_share_identity(self):
        first = self.tracker.observe('a', 1, self.alice, at=100, position=(.4, .5))
        self.tracker.set_visible('a', {1, 2})
        second = self.tracker.observe('a', 2, self.alice, at=101, position=(.41, .5))
        self.assertNotEqual(first, second)

    def test_ambiguous_observation_is_pending_and_not_counted(self):
        first = self.tracker.observe('a', 1, self.alice, at=100)
        second = self.tracker.observe('a', 2, self.alice, at=100)
        self.assertIsNone(self.tracker.observe('b', 3, self.alice, at=110))
        self.assertFalse(self.tracker.passage(None, 'b', 'ENTRY', at=111))
        self.assertEqual(len(self.tracker.people), 2)
        self.assertIn(('b', 3), self.tracker.pending)
        self.assertNotEqual(first, second)

    def test_rapid_direction_reversal_waits_for_review(self):
        identifier = self.tracker.observe('a', 1, self.alice, at=100)
        self.assertTrue(self.tracker.passage(identifier, 'a', 'EXIT', at=101))
        self.assertFalse(self.tracker.passage(identifier, 'a', 'ENTRY', at=103))
        self.assertTrue(self.tracker.passage(identifier, 'a', 'ENTRY', at=107))

    def test_operator_can_resolve_ambiguous_track(self):
        first = self.tracker.observe('a', 1, self.alice, at=100)
        self.tracker.observe('a', 2, self.alice, at=100)
        self.assertIsNone(self.tracker.observe('b', 3, self.alice, at=110))
        self.assertEqual(first, self.tracker.resolve('b', 3, first, at=111))
        self.assertEqual(first, self.tracker.identity('b', 3))
        self.assertNotIn(('b', 3), self.tracker.pending)

    def test_face_vector_reassociates_same_person_despite_posture_change(self):
        face_a = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
        first = self.tracker.observe(
            'a', 1, self.alice, at=100, position=(0.5, 0.5),
            face_vector=face_a, has_face=True, snapshot='/snapshots/face_a.jpg'
        )
        self.tracker.set_visible('a', {2})
        second = self.tracker.observe(
            'a', 2, self.bob, at=105, position=(0.55, 0.52),
            face_vector=face_a, has_face=True
        )
        self.assertEqual(first, second)

    def test_get_people_excludes_unconfirmed_non_face_objects(self):
        # Detecção sem passagem e sem rosto validado (ex.: guarda-chuva ou cadeira) não entra em Pessoas Salvas
        obj_id = self.tracker.observe('a', 10, self.alice, at=100, has_face=False)
        self.assertIsNotNone(obj_id)
        self.assertEqual(len(self.tracker.get_people(at=101)), 0)

        # Quando um rosto real é validado ou ocorre passagem no portal, entra em Pessoas Salvas
        face_vec = np.array([0.0, 1.0, 0.0, 0.0], dtype=np.float32)
        person_id = self.tracker.observe(
            'a', 11, self.bob, at=100,
            face_vector=face_vec, has_face=True, snapshot='/snapshots/face_real.jpg'
        )
        people = self.tracker.get_people(at=101)
        self.assertEqual(len(people), 1)
        self.assertEqual(people[0]['id'], person_id)
        self.assertTrue(people[0]['has_face'])


if __name__ == '__main__':
    unittest.main()
