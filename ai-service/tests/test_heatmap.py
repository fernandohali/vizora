import time

from app.vision.heatmap import GRID_H, GRID_W, HeatmapStore


def test_accumulates_person_seconds_per_cell(tmp_path):
    store = HeatmapStore(tmp_path / "heat.npz")
    t0 = 100.0
    store.add("cam-a", (0.5, 0.9), t0)          # primeiro quadro: sem dt ainda
    store.add("cam-a", (0.5, 0.9), t0 + 0.5)    # +0.5 s
    store.add("cam-a", (0.1, 0.1), t0 + 0.5)    # mesmo quadro, outra pessoa: mesmo dt
    store.add("cam-a", (0.5, 0.9), t0 + 1.0)    # +0.5 s
    out = store.query(15)
    assert out["grid"] == [GRID_W, GRID_H]
    cam = out["cameras"]["cam-a"]
    cells = {(x, y): v for x, y, v in cam["cells"]}
    assert cells[(int(0.5 * GRID_W), int(0.9 * GRID_H))] == 1.0
    assert cells[(int(0.1 * GRID_W), int(0.1 * GRID_H))] == 0.5
    assert cam["max"] == 1.0
    assert cam["person_seconds"] == 1.5


def test_gaps_are_capped_and_out_of_frame_ignored(tmp_path):
    store = HeatmapStore(tmp_path / "heat.npz")
    store.add("cam-a", (0.2, 0.2), 0.0)
    store.add("cam-a", (0.2, 0.2), 30.0)   # 30 s sem quadro: conta no máximo 1 s
    store.add("cam-a", (1.5, 0.2), 31.0)   # fora da imagem
    assert store.query(15)["cameras"]["cam-a"]["person_seconds"] == 1.0


def test_persists_and_resets(tmp_path):
    path = tmp_path / "heat.npz"
    store = HeatmapStore(path)
    store.add("cam-a", (0.3, 0.3), 0.0)
    store.add("cam-a", (0.3, 0.3), 0.8)
    store.save()
    again = HeatmapStore(path)
    assert again.query(60)["cameras"]["cam-a"]["person_seconds"] == 0.8
    again.reset("cam-a")
    assert again.query(60)["cameras"] == {}


def test_window_excludes_old_minutes(tmp_path, monkeypatch):
    store = HeatmapStore(tmp_path / "heat.npz")
    now = time.time()
    monkeypatch.setattr(time, "time", lambda: now - 30 * 60)  # 30 min atrás
    store.add("cam-a", (0.4, 0.4), 0.0)
    store.add("cam-a", (0.4, 0.4), 1.0)
    monkeypatch.setattr(time, "time", lambda: now)
    assert store.query(15)["cameras"] == {}
    assert store.query(60)["cameras"]["cam-a"]["person_seconds"] == 1.0
