"""Testes da contagem de presentes (sem GPU e sem YOLO).

Execução dentro da pasta ai-service:
    python -m unittest discover -s tests -v
"""
import os
import threading
import unittest
from unittest import mock

import numpy as np

from app.vision.presence import (
    PresenceCounter, PresenceMonitor, merge_boxes, presence_cameras, presence_enabled_for,
    summarize_presence, tile_grid, touches_inner_edge,
)

SEATED = [100, 200, 160, 320]
OTHER = [400, 200, 460, 330]


def scans(counter, frames, start=0.0, step=1.0, verify=None):
    now = start
    for frame in frames:
        boxes = [b for b, _ in frame]
        scores = [s for _, s in frame]
        counter.update(boxes, scores, now, verify=verify)
        now += step
    return now


class TestTiles(unittest.TestCase):
    def test_tiles_cover_whole_frame_with_overlap(self):
        tiles = tile_grid(1280, 720, rows=2, cols=3, overlap=0.25)
        self.assertEqual(len(tiles), 6)
        self.assertEqual(min(x for x, _, _, _ in tiles), 0)
        self.assertEqual(min(y for _, y, _, _ in tiles), 0)
        self.assertEqual(max(x + w for x, _, w, _ in tiles), 1280)
        self.assertEqual(max(y + h for _, y, _, h in tiles), 720)
        (x0, _, w0, _), (x1, _, _, _) = tiles[0], tiles[1]
        self.assertGreater(x0 + w0, x1)  # blocos vizinhos se sobrepõem

    def test_single_tile_is_whole_frame(self):
        self.assertEqual(tile_grid(640, 480, rows=1, cols=1), [(0, 0, 640, 480)])

    def test_box_cut_by_inner_tile_edge(self):
        tile = (400, 0, 500, 400)
        self.assertTrue(touches_inner_edge((401, 50, 450, 200), tile, 1280, 720))   # borda esquerda interna
        self.assertTrue(touches_inner_edge((600, 300, 700, 399), tile, 1280, 720))  # borda de baixo interna
        self.assertFalse(touches_inner_edge((450, 0, 500, 100), tile, 1280, 720))   # topo = borda do quadro
        self.assertFalse(touches_inner_edge((500, 100, 600, 300), tile, 1280, 720))


class TestMergeBoxes(unittest.TestCase):
    def test_same_person_from_two_tiles_counts_once(self):
        keep = merge_boxes([[100, 100, 200, 400], [102, 98, 201, 395]], [0.8, 0.6])
        self.assertEqual(keep, [0])

    def test_body_part_inside_full_box_is_dropped(self):
        keep = merge_boxes([[100, 100, 200, 400], [110, 120, 190, 260]], [0.5, 0.7])
        self.assertEqual(keep, [1])  # fica a de maior confiança, a outra está contida
        keep = merge_boxes([[100, 100, 200, 400], [110, 120, 190, 260]], [0.9, 0.7])
        self.assertEqual(keep, [0])

    def test_neighbours_side_by_side_are_kept(self):
        keep = merge_boxes([[100, 100, 160, 260], [140, 100, 200, 260]], [0.8, 0.7])
        self.assertEqual(sorted(keep), [0, 1])


class TestPresenceCounter(unittest.TestCase):
    def test_seated_person_counts_after_persisting(self):
        counter = PresenceCounter(window=5, min_hits=3)
        scans(counter, [[(SEATED, 0.8)]] * 2)
        self.assertEqual(counter.count, 0)  # ainda não persistiu
        scans(counter, [[(SEATED, 0.8)]], start=2.0)
        self.assertEqual(counter.count, 1)

    def test_one_frame_flicker_never_counts(self):
        counter = PresenceCounter(window=5, min_hits=3)
        scans(counter, [[(SEATED, 0.9)], [], [], [], []])
        self.assertEqual(counter.count, 0)

    def test_low_confidence_needs_second_model(self):
        asked = []

        def verify(boxes):
            asked.append(len(boxes))
            return [False] * len(boxes)

        counter = PresenceCounter(window=5, min_hits=3, trust_conf=0.6)
        scans(counter, [[(SEATED, 0.31)]] * 4, verify=verify)
        self.assertEqual(counter.count, 0)
        self.assertEqual(asked, [1])  # perguntou uma vez e não repete a cada varredura
        self.assertEqual(counter.summary()["rejected"], 1)

    def test_second_model_confirms(self):
        counter = PresenceCounter(window=5, min_hits=3, trust_conf=0.6)
        scans(counter, [[(SEATED, 0.4)]] * 3, verify=lambda boxes: [True] * len(boxes))
        self.assertEqual(counter.count, 1)
        self.assertEqual(counter.confirmed()[0].reason, "segundo modelo")

    def test_high_confidence_skips_second_model(self):
        def verify(boxes):
            raise AssertionError("não deveria verificar")

        counter = PresenceCounter(window=5, min_hits=3, trust_conf=0.6)
        scans(counter, [[(SEATED, 0.85)]] * 3, verify=verify)
        self.assertEqual(counter.count, 1)

    def test_without_verifier_uses_fallback_confidence(self):
        counter = PresenceCounter(window=5, min_hits=3, trust_conf=0.6, fallback_conf=0.45)
        scans(counter, [[(SEATED, 0.5), (OTHER, 0.3)]] * 3)
        self.assertEqual(counter.count, 1)

    def test_rejected_is_checked_again_later(self):
        answers = iter([[False], [True]])
        counter = PresenceCounter(window=5, min_hits=3, reverify_seconds=20)
        now = scans(counter, [[(SEATED, 0.4)]] * 3, verify=lambda boxes: next(answers))
        self.assertEqual(counter.count, 0)
        scans(counter, [[(SEATED, 0.4)]] * 25, start=now, verify=lambda boxes: next(answers))
        self.assertEqual(counter.count, 1)

    def test_rejected_confirms_at_once_when_confidence_rises(self):
        counter = PresenceCounter(window=5, min_hits=3, trust_conf=0.6, reverify_seconds=60)
        now = scans(counter, [[(SEATED, 0.4)]] * 3, verify=lambda boxes: [False] * len(boxes))
        self.assertEqual(counter.summary()["rejected"], 1)
        scans(counter, [[(SEATED, 0.75)]], start=now, verify=lambda boxes: [False] * len(boxes))
        self.assertEqual(counter.count, 1)
        self.assertEqual(counter.confirmed()[0].reason, "confiança alta")

    def test_static_false_positive_stays_rejected(self):
        asked = []

        def verify(boxes):
            asked.append(len(boxes))
            return [False] * len(boxes)

        counter = PresenceCounter(window=5, min_hits=3, trust_conf=0.6, reverify_seconds=5)
        scans(counter, [[(SEATED, 0.31)]] * 30, verify=verify)  # placa parada por 30 s
        self.assertEqual(counter.count, 0)
        self.assertEqual(len(asked), 6)  # rechecada a cada 5 s, sempre recusada

    def test_confirmed_person_survives_short_occlusion_then_leaves(self):
        counter = PresenceCounter(window=5, min_hits=3, forget_seconds=12)
        now = scans(counter, [[(SEATED, 0.8)]] * 3)
        now = scans(counter, [[]] * 8, start=now)  # encoberto por 8 s
        self.assertEqual(counter.count, 1)
        scans(counter, [[]] * 6, start=now)  # saiu
        self.assertEqual(counter.count, 0)

    def test_walker_trail_does_not_count_twice(self):
        # Pessoa anda rápido perto da câmera: entre varreduras pula mais que a própria
        # largura, vira candidato novo; o antigo (confirmado) não pode somar.
        counter = PresenceCounter(window=5, min_hits=3, mobile_forget_seconds=3)
        frames = [[([100, 200, 160, 320], 0.9)], [([100, 220, 160, 340], 0.9)], [([100, 240, 160, 360], 0.9)],
                  [([100, 300, 160, 420], 0.9)], [([100, 305, 160, 425], 0.9)], [([100, 310, 160, 430], 0.9)]]
        scans(counter, frames)
        self.assertEqual(len([c for c in counter.candidates if c.state == "confirmed"]), 2)  # rastro + atual
        self.assertEqual(counter.count, 1)

    def test_walker_who_left_stops_counting_fast(self):
        counter = PresenceCounter(window=5, min_hits=3, forget_seconds=12, mobile_forget_seconds=3)
        frames = [[([100 + 15 * i, 200, 160 + 15 * i, 320], 0.9)] for i in range(4)]
        now = scans(counter, frames)
        self.assertEqual(counter.count, 1)
        scans(counter, [[]] * 4, start=now)  # saiu do quadro
        self.assertEqual(counter.count, 0)

    def test_seated_neighbour_hidden_still_counts(self):
        # Sentado encoberto por quem está ao lado: parado, então continua contando.
        counter = PresenceCounter(window=5, min_hits=3, forget_seconds=12)
        now = scans(counter, [[(SEATED, 0.8), ([120, 210, 180, 330], 0.8)]] * 3)
        scans(counter, [[([120, 210, 180, 330], 0.8)]] * 5, start=now)
        self.assertEqual(counter.count, 2)

    def test_two_people_count_two(self):
        counter = PresenceCounter(window=5, min_hits=3)
        scans(counter, [[(SEATED, 0.8), (OTHER, 0.9)]] * 3)
        self.assertEqual(counter.count, 2)

    def test_walking_person_keeps_one_identity(self):
        counter = PresenceCounter(window=5, min_hits=3)
        frames = [[([100 + 20 * i, 200, 160 + 20 * i, 320], 0.8)] for i in range(4)]
        scans(counter, frames)
        self.assertEqual(counter.count, 1)
        self.assertEqual(len(counter.candidates), 1)


class TestPresenceCameras(unittest.TestCase):
    def test_reads_list_from_env(self):
        with mock.patch.dict(os.environ, {"UEFLUX_PRESENCE_CAMERAS": "cam-a, cam-b,,"}):
            self.assertEqual(presence_cameras(), {"cam-a", "cam-b"})

    def test_empty_by_default(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(presence_cameras(), set())
            self.assertFalse(presence_enabled_for("cam-a"))

    def test_all_turns_on_every_camera(self):
        for value in ("all", "*", "todas"):
            with mock.patch.dict(os.environ, {"UEFLUX_PRESENCE_CAMERAS": value}):
                self.assertTrue(presence_enabled_for("qualquer-camera"))

    def test_list_turns_on_only_listed(self):
        with mock.patch.dict(os.environ, {"UEFLUX_PRESENCE_CAMERAS": "cam-a"}):
            self.assertTrue(presence_enabled_for("cam-a"))
            self.assertFalse(presence_enabled_for("cam-b"))


def camera(cid, people, status="processing", running=True, last_scan_at=100.0):
    return {"camera_id": cid, "status": status, "running": running, "people_present": people,
            "presence": {"last_scan_at": last_scan_at, "pending": 0, "rejected": 0, "scan_ms": 50.0}}


class TestSummarizePresence(unittest.TestCase):
    def test_total_sums_cameras(self):
        s = summarize_presence([camera("a", 31), camera("b", 12)], now=101)
        self.assertEqual(s["total"], 43)
        self.assertEqual(s["cameras_counted"], 2)
        self.assertEqual([row["camera_id"] for row in s["cameras"]], ["a", "b"])  # maior primeiro

    def test_offline_and_stale_cameras_stay_out(self):
        s = summarize_presence([camera("a", 10), camera("b", 7, status="reconnecting"),
                                camera("c", 5, last_scan_at=50.0)], now=101)
        self.assertEqual(s["total"], 10)
        reasons = {row["camera_id"]: row["reason"] for row in s["cameras"]}
        self.assertEqual(reasons["b"], "câmera sem vídeo")
        self.assertEqual(reasons["c"], "sem varredura recente")

    def test_excluded_camera_is_listed_but_not_summed(self):
        s = summarize_presence([camera("a", 10), camera("b", 4)], now=101, excluded={"b"})
        self.assertEqual(s["total"], 10)
        self.assertFalse(next(r for r in s["cameras"] if r["camera_id"] == "b")["in_total"])

    def test_cameras_without_presence_are_ignored(self):
        s = summarize_presence([{"camera_id": "x", "status": "processing", "running": True,
                                 "people_present": None, "presence": None}], now=101)
        self.assertEqual(s["total"], 0)
        self.assertEqual(s["cameras"], [])


class TestBackgroundScan(unittest.TestCase):
    def test_offer_scans_in_background_once_per_interval(self):
        scanned = threading.Event()
        monitor = PresenceMonitor(detect_engine=None, interval=60)
        frames = []

        def fake_scan(img, now=None):
            frames.append(img)
            scanned.set()

        monitor.scan = fake_scan
        monitor.start()
        self.addCleanup(monitor.stop)
        img = np.zeros((4, 4, 3), dtype=np.uint8)
        self.assertTrue(monitor.offer(img, now=0.0))
        self.assertTrue(scanned.wait(2))
        self.assertFalse(monitor.offer(img, now=1.0))  # antes do intervalo
        img[:] = 255  # o worker desenha por cima depois; a varredura usa a cópia
        self.assertEqual(int(frames[0].max()), 0)

    def test_scan_error_is_reported_not_raised(self):
        done = threading.Event()
        monitor = PresenceMonitor(detect_engine=None, interval=0.2)

        def broken(img, now=None):
            done.set()
            raise RuntimeError("GPU sumiu")

        monitor.scan = broken
        monitor.start()
        self.addCleanup(monitor.stop)
        monitor.offer(np.zeros((2, 2, 3), dtype=np.uint8), now=0.0)
        self.assertTrue(done.wait(2))
        for _ in range(50):
            if monitor.last_error:
                break
            threading.Event().wait(0.02)
        self.assertIn("GPU sumiu", monitor.last_error)


if __name__ == "__main__":
    unittest.main()
