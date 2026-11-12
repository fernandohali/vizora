"""Fila persistente de passagens: entrega, reenvio e idempotência — DADOS SIMULADOS.

O backend é substituído por um dublê em memória que imita /api/events/batch
(idempotente por passageUid) e /api/cameras/{id}/status.
"""
import tempfile
import unittest
from pathlib import Path

from app.services.outbox import Outbox


class FakeResponse:
    def __init__(self, status_code, body=None):
        self.status_code = status_code
        self._body = body or {}
        self.text = str(body)

    def json(self):
        return self._body


class FakeBackend:
    """Imita o backend: grava cada passageUid uma única vez."""

    def __init__(self):
        self.online = True
        self.stored = {}
        self.statuses = []
        self.known_cameras = {"cam-1"}
        self.calls = 0

    def post(self, url, body):
        self.calls += 1
        if not self.online:
            raise ConnectionError("backend fora do ar")
        if url.endswith("/api/events/batch"):
            results = []
            for p in body["passages"]:
                if p["cameraId"] not in self.known_cameras:
                    results.append({"passageUid": p["passageUid"], "status": "rejected", "error": "câmera"})
                elif p["passageUid"] in self.stored:
                    results.append({"passageUid": p["passageUid"], "status": "duplicate"})
                else:
                    self.stored[p["passageUid"]] = p
                    results.append({"passageUid": p["passageUid"], "status": "created"})
            return FakeResponse(200, {"results": results})
        if "/api/cameras/" in url:
            self.statuses.append((url, body))
            return FakeResponse(200, {})
        return FakeResponse(404)


class TestOutbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "outbox.sqlite3"
        self.backend = FakeBackend()

    def tearDown(self):
        self.tmp.cleanup()

    def make(self):
        return Outbox(self.path, base_url="http://backend", post=self.backend.post, max_backoff=0)

    def passage(self, outbox, camera="cam-1", event_type="ENTRY"):
        return outbox.enqueue_passage(camera_id=camera, event_type=event_type, tracker_id=1,
                                      counting_line_id="line-1")

    def test_delivers_and_clears_queue(self):
        outbox = self.make()
        uid = self.passage(outbox)
        outbox.flush_once()
        self.assertIn(uid, self.backend.stored)
        self.assertEqual(outbox.stats()["pending"], 0)
        self.assertEqual(self.backend.stored[uid]["countingLineId"], "line-1")

    def test_backend_down_keeps_passages_for_retry(self):
        outbox = self.make()
        self.backend.online = False
        uids = [self.passage(outbox) for _ in range(3)]
        outbox.flush_once()
        self.assertEqual(outbox.stats()["pending"], 3)
        self.assertIsNotNone(outbox.stats()["last_error"])
        self.backend.online = True
        outbox.flush_once()
        self.assertEqual(set(self.backend.stored), set(uids))
        self.assertEqual(outbox.stats()["pending"], 0)

    def test_queue_survives_restart(self):
        # Cenário 10 (lado da IA): passagens não entregues sobrevivem ao reinício.
        self.backend.online = False
        first = self.make()
        uid = self.passage(first)
        first.flush_once()
        del first
        self.backend.online = True
        second = self.make()
        self.assertEqual(second.stats()["pending"], 1)
        second.flush_once()
        self.assertIn(uid, self.backend.stored)

    def test_resend_after_lost_response_does_not_duplicate(self):
        # O backend gravou, mas a resposta se perdeu: o reenvio volta como "duplicate".
        outbox = self.make()
        uid = self.passage(outbox)
        self.backend.stored[uid] = {"passageUid": uid}
        outbox.flush_once()
        self.assertEqual(len(self.backend.stored), 1)
        self.assertEqual(outbox.stats()["pending"], 0)

    def test_rejected_passage_goes_to_dead_letter(self):
        outbox = self.make()
        self.passage(outbox, camera="cam-desconhecida")
        ok = self.passage(outbox)
        outbox.flush_once()
        stats = outbox.stats()
        self.assertEqual(stats["pending"], 0)
        self.assertEqual(stats["dead"], 1)
        self.assertIn(ok, self.backend.stored)
        self.assertEqual(outbox.dead_items()[0]["payload"]["cameraId"], "cam-desconhecida")

    def test_each_passage_has_unique_uid(self):
        outbox = self.make()
        uids = {self.passage(outbox) for _ in range(50)}
        self.assertEqual(len(uids), 50)

    def test_camera_status_is_delivered(self):
        outbox = self.make()
        outbox.enqueue_camera_status("cam-1", "reconnecting", "Câmera fora da rede")
        outbox.flush_once()
        self.assertEqual(len(self.backend.statuses), 1)
        url, body = self.backend.statuses[0]
        self.assertTrue(url.endswith("/api/cameras/cam-1/status"))
        self.assertEqual(body["status"], "reconnecting")


if __name__ == "__main__":
    unittest.main()
