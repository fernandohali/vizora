"""Testes do motor de inferência em lote (sem GPU e sem YOLO).

Execução dentro da pasta ai-service:
    python -m unittest discover -s tests -v
"""
import os
import threading
import unittest
from unittest import mock

import numpy as np

from app.vision.batch_inference import (
    BatchInferenceEngine, batch_inference_enabled, filter_confidence,
)


class FakePredict:
    """Registra cada lote e devolve 'res-<imagem>' na mesma ordem."""

    def __init__(self, fail_on=None, gate=None):
        self.calls = []
        self.fail_on = fail_on
        self.gate = gate
        self.lock = threading.Lock()

    def __call__(self, images, conf):
        if self.gate is not None:
            self.gate.wait(2)
        with self.lock:
            self.calls.append((list(images), conf))
        if self.fail_on is not None and self.fail_on in images:
            raise ValueError("falha simulada")
        return [f"res-{image}" for image in images]


class FakeBoxes:
    def __init__(self, conf):
        self.conf = np.asarray(conf, dtype=float)

    def __len__(self):
        return len(self.conf)


class FakeResult:
    def __init__(self, conf):
        self.boxes = FakeBoxes(conf)

    def __getitem__(self, keep):
        return FakeResult(self.boxes.conf[keep])


class TestBatchInferenceEngine(unittest.TestCase):
    def make(self, predict, **kwargs):
        engine = BatchInferenceEngine(predict, **kwargs)
        self.addCleanup(engine.stop)
        return engine

    def test_single_frame_returns_its_result(self):
        engine = self.make(FakePredict(), max_batch=4, max_wait_ms=0)
        self.assertEqual(engine.infer("a", 0.3, timeout=2), "res-a")

    def test_queued_frames_share_one_batch_in_order(self):
        predict = FakePredict()
        engine = self.make(predict, max_batch=4, max_wait_ms=300)
        futures = [engine.submit(name, 0.3) for name in "abcd"]
        self.assertEqual([f.result(timeout=2) for f in futures], ["res-a", "res-b", "res-c", "res-d"])
        self.assertEqual(predict.calls, [(["a", "b", "c", "d"], 0.3)])
        self.assertEqual(engine.stats()["batch_sizes"], {"4": 1})

    def test_batch_never_exceeds_max(self):
        gate = threading.Event()
        predict = FakePredict(gate=gate)
        engine = self.make(predict, max_batch=4, max_wait_ms=300)
        futures = [engine.submit(i, 0.3) for i in range(7)]
        gate.set()
        self.assertEqual([f.result(timeout=3) for f in futures], [f"res-{i}" for i in range(7)])
        self.assertTrue(all(len(images) <= 4 for images, _ in predict.calls))
        self.assertEqual(sum(len(images) for images, _ in predict.calls), 7)
        self.assertEqual(engine.stats()["frames"], 7)

    def test_error_reaches_every_frame_of_the_batch_and_engine_recovers(self):
        predict = FakePredict(fail_on="ruim")
        engine = self.make(predict, max_batch=4, max_wait_ms=300)
        futures = [engine.submit(name, 0.3) for name in ("ok", "ruim")]
        for future in futures:
            with self.assertRaises(ValueError):
                future.result(timeout=2)
        self.assertEqual(engine.stats()["errors"], 1)
        self.assertEqual(engine.infer("depois", 0.3, timeout=2), "res-depois")

    def test_wrong_result_count_is_an_error(self):
        engine = self.make(lambda images, conf: ["só um"], max_batch=4, max_wait_ms=300)
        futures = [engine.submit(name, 0.3) for name in "ab"]
        for future in futures:
            with self.assertRaises(RuntimeError):
                future.result(timeout=2)

    def test_batch_uses_lowest_confidence_and_filters_the_rest(self):
        calls = []

        def predict(images, conf):
            calls.append(conf)
            return [FakeResult([0.35, 0.5, 0.9]) for _ in images]

        engine = self.make(predict, max_batch=4, max_wait_ms=300)
        low, high = engine.submit("a", 0.32), engine.submit("b", 0.6)
        self.assertEqual(list(low.result(timeout=2).boxes.conf), [0.35, 0.5, 0.9])
        self.assertEqual(list(high.result(timeout=2).boxes.conf), [0.9])
        self.assertEqual(calls, [0.32])

    def test_submit_after_stop_is_refused(self):
        engine = BatchInferenceEngine(FakePredict(), max_batch=4, max_wait_ms=0)
        engine.stop()
        self.assertFalse(engine.alive)
        with self.assertRaises(RuntimeError):
            engine.submit("a", 0.3)


class TestFilterConfidence(unittest.TestCase):
    def test_keeps_result_untouched_when_nothing_to_remove(self):
        result = FakeResult([0.5, 0.7])
        self.assertIs(filter_confidence(result, 0.4), result)

    def test_empty_result_is_returned_as_is(self):
        result = FakeResult([])
        self.assertIs(filter_confidence(result, 0.4), result)


class TestBatchInferenceEnabled(unittest.TestCase):
    def test_off_by_default(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(batch_inference_enabled("cuda:0"))

    def test_on_with_gpu(self):
        with mock.patch.dict(os.environ, {"UEFLUX_BATCH_INFERENCE": "1"}):
            self.assertTrue(batch_inference_enabled("cuda:0"))

    def test_never_on_cpu(self):
        with mock.patch.dict(os.environ, {"UEFLUX_BATCH_INFERENCE": "1"}):
            self.assertFalse(batch_inference_enabled("cpu"))


if __name__ == "__main__":
    unittest.main()
