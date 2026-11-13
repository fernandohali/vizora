"""Contagem de presentes: quantas pessoas estão no ambiente agora, inclusive sentadas.

A contagem de passagens descarta quem fica parado (para não confundir cadeira com
gente); aqui é o contrário: quem está sentado no auditório precisa contar. Para
ter certeza de que é uma pessoa, cada candidato passa por três etapas:

1. Detecção por blocos: o quadro é dividido em blocos sobrepostos (mais o quadro
   inteiro), para enxergar pessoas pequenas ao fundo. Caixas cortadas na borda
   interna de um bloco são descartadas; a mesma pessoa aparece inteira no bloco
   vizinho ou no quadro inteiro.
2. Persistência: o candidato precisa aparecer em ``min_hits`` das últimas
   ``window`` varreduras (uma por ``interval`` segundos).
3. Confirmação: com confiança alta (``trust_conf``) já conta; senão um segundo
   modelo, maior, olha o recorte e precisa concordar que é pessoa.

Uma pessoa confirmada continua contando enquanto for vista nos últimos
``forget_seconds`` (cobre quem fica encoberto por alguns segundos).

Ligado por câmera com ``UEFLUX_PRESENCE_CAMERAS=cam-a,cam-b``.
"""
import os
import threading
import time
from collections import deque

import numpy as np

TRUE_VALUES = ("1", "true", "yes", "on", "sim")


def tile_grid(width, height, rows=2, cols=3, overlap=0.25):
    """Blocos (x, y, w, h) sobrepostos que cobrem o quadro inteiro."""
    rows, cols = max(1, int(rows)), max(1, int(cols))
    overlap = min(max(float(overlap), 0.0), 0.9)
    tile_h = min(height, int(round(height / (rows - (rows - 1) * overlap))))
    tile_w = min(width, int(round(width / (cols - (cols - 1) * overlap))))
    tiles = []
    for r in range(rows):
        y = 0 if rows == 1 else round(r * (height - tile_h) / (rows - 1))
        for c in range(cols):
            x = 0 if cols == 1 else round(c * (width - tile_w) / (cols - 1))
            tiles.append((x, y, tile_w, tile_h))
    return tiles


def _areas(boxes):
    return np.clip(boxes[:, 2] - boxes[:, 0], 0, None) * np.clip(boxes[:, 3] - boxes[:, 1], 0, None)


def _overlap(a, b):
    """(IoU, interseção / menor área) entre duas caixas xyxy."""
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    if inter <= 0:
        return 0.0, 0.0
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    union = area_a + area_b - inter
    return (inter / union if union > 0 else 0.0), inter / max(1e-9, min(area_a, area_b))


def merge_boxes(boxes, scores, iou_threshold=0.5, contain_threshold=0.85):
    """Junta caixas repetidas da mesma pessoa vindas de blocos diferentes.

    Remove a caixa de menor confiança quando ela coincide com outra (IoU) ou
    fica quase toda dentro dela (pedaço do corpo detectado num bloco).
    Devolve os índices mantidos, da maior para a menor confiança.
    """
    boxes = np.asarray(boxes, dtype=float).reshape(-1, 4)
    scores = np.asarray(scores, dtype=float).reshape(-1)
    areas = _areas(boxes)
    keep = []
    for i in np.argsort(-scores, kind="stable"):
        if areas[i] <= 0:
            continue
        duplicate = False
        for j in keep:
            iou, contained = _overlap(boxes[i], boxes[j])
            if iou >= iou_threshold or contained >= contain_threshold:
                duplicate = True
                break
        if not duplicate:
            keep.append(int(i))
    return keep


def touches_inner_edge(box, tile, frame_w, frame_h, margin=2.0):
    """Caixa encostada numa borda do bloco que não é borda do quadro = pessoa cortada."""
    x, y, w, h = tile
    x1, y1, x2, y2 = box
    return ((x > 0 and x1 <= x + margin) or (y > 0 and y1 <= y + margin)
            or (x + w < frame_w and x2 >= x + w - margin)
            or (y + h < frame_h and y2 >= y + h - margin))


def _center(box):
    return (box[0] + box[2]) / 2, (box[1] + box[3]) / 2


class Candidate:
    __slots__ = ("id", "box", "hits", "max_conf", "first_seen", "last_seen", "state", "state_at", "reason",
                 "origin", "travel")

    def __init__(self, cid, box, conf, now, window):
        self.id = cid
        self.box = np.asarray(box, dtype=float)
        self.origin = _center(self.box)
        self.travel = 0.0  # maior deslocamento desde que apareceu, em alturas da própria caixa
        self.hits = deque([True], maxlen=window)
        self.max_conf = float(conf)
        self.first_seen = now
        self.last_seen = now
        self.state = "new"        # new -> confirmed | rejected
        self.state_at = now
        self.reason = None


class PresenceCounter:
    """Acompanha candidatos entre varreduras e decide quem é pessoa confirmada."""

    def __init__(self, window=5, min_hits=3, forget_seconds=12.0, match_iou=0.3,
                 trust_conf=0.6, fallback_conf=0.45, reverify_seconds=5.0, smoothing=0.4,
                 mobile_forget_seconds=3.0, mobile_travel=0.3):
        self.window = max(1, int(window))
        self.min_hits = max(1, min(int(min_hits), self.window))
        # Quem está parado (sentado) e some de vista continua contando por
        # forget_seconds (está encoberto). Quem anda e some já foi embora ou virou
        # outro candidato mais à frente: sai em mobile_forget_seconds.
        self.forget_seconds = float(forget_seconds)
        self.mobile_forget_seconds = float(mobile_forget_seconds)
        self.mobile_travel = float(mobile_travel)
        self._last_update = None
        self.match_iou = float(match_iou)
        self.trust_conf = float(trust_conf)
        self.fallback_conf = float(fallback_conf)
        self.reverify_seconds = float(reverify_seconds)
        self.smoothing = float(smoothing)
        self.candidates = []
        self._next_id = 1
        self.verified = 0
        self.rejected_total = 0

    def _match(self, boxes):
        """Pares (candidato, detecção): sobreposição ou centro próximo (quem andou um pouco)."""
        pairs = []
        for ci, cand in enumerate(self.candidates):
            ch = max(1.0, cand.box[3] - cand.box[1])
            ccx, ccy = (cand.box[0] + cand.box[2]) / 2, (cand.box[1] + cand.box[3]) / 2
            for di, box in enumerate(boxes):
                iou, _ = _overlap(cand.box, box)
                dist = np.hypot((box[0] + box[2]) / 2 - ccx, (box[1] + box[3]) / 2 - ccy)
                if iou >= self.match_iou or dist <= 0.35 * ch:
                    pairs.append((-iou, dist, ci, di))
        pairs.sort()
        used_c, used_d, matches = set(), set(), []
        for _, _, ci, di in pairs:
            if ci in used_c or di in used_d:
                continue
            used_c.add(ci)
            used_d.add(di)
            matches.append((ci, di))
        return matches, used_d

    def update(self, boxes, scores, now, verify=None):
        """Registra uma varredura. ``verify(lista de caixas) -> lista de bool``."""
        boxes = np.asarray(boxes, dtype=float).reshape(-1, 4)
        scores = np.asarray(scores, dtype=float).reshape(-1)
        matches, used_d = self._match(boxes)
        matched_c = set()
        for ci, di in matches:
            cand = self.candidates[ci]
            cand.box = (1 - self.smoothing) * cand.box + self.smoothing * boxes[di]
            cx, cy = _center(boxes[di])
            height = max(1.0, boxes[di][3] - boxes[di][1])
            cand.travel = max(cand.travel, float(np.hypot(cx - cand.origin[0], cy - cand.origin[1])) / height)
            cand.hits.append(True)
            cand.max_conf = max(cand.max_conf, float(scores[di]))
            cand.last_seen = now
            matched_c.add(ci)
        for ci, cand in enumerate(self.candidates):
            if ci not in matched_c:
                cand.hits.append(False)
        for di in range(len(boxes)):
            if di not in used_d:
                self.candidates.append(Candidate(self._next_id, boxes[di], scores[di], now, self.window))
                self._next_id += 1
        self.candidates = [c for c in self.candidates if now - c.last_seen <= self._forget_after(c)]
        self._last_update = now
        self._decide(now, verify)
        return self.confirmed()

    def _mobile(self, cand):
        return cand.travel >= self.mobile_travel

    def _forget_after(self, cand):
        return self.mobile_forget_seconds if self._mobile(cand) else self.forget_seconds

    def _decide(self, now, verify):
        # Recusado volta a ser avaliado depois de reverify_seconds (a recusa pode ter
        # vindo de um quadro ruim, com a pessoa andando) ou na hora, se agora a
        # confiança do detector ficou alta.
        ready = [c for c in self.candidates
                 if c.state != "confirmed" and c.last_seen == now and sum(c.hits) >= self.min_hits
                 and (c.state == "new" or c.max_conf >= self.trust_conf
                      or now - c.state_at >= self.reverify_seconds)]
        to_check = []
        for cand in ready:
            if cand.max_conf >= self.trust_conf:
                self._set(cand, "confirmed", now, "confiança alta")
            else:
                to_check.append(cand)
        if not to_check:
            return
        answers = verify([c.box.copy() for c in to_check]) if verify is not None else None
        for i, cand in enumerate(to_check):
            if answers is None:
                ok, reason = cand.max_conf >= self.fallback_conf, "sem verificador"
            else:
                ok, reason = bool(answers[i]), "segundo modelo"
            self.verified += 1
            if ok:
                self._set(cand, "confirmed", now, reason)
            else:
                self.rejected_total += 1
                self._set(cand, "rejected", now, reason)

    @staticmethod
    def _set(cand, state, now, reason):
        cand.state = state
        cand.state_at = now
        cand.reason = reason

    def confirmed(self):
        """Pessoas confirmadas que contam agora.

        Um confirmado que andou e não foi visto nesta varredura, mas está em cima
        de alguém visto agora, é o rastro da mesma pessoa: não conta duas vezes.
        """
        seen_now = [c for c in self.candidates if c.last_seen == self._last_update and c.state == "confirmed"]
        people = []
        for cand in self.candidates:
            if cand.state != "confirmed":
                continue
            if cand.last_seen != self._last_update and self._mobile(cand) and any(
                    other is not cand and self._successor(cand, other) for other in seen_now):
                continue
            people.append(cand)
        return people

    @staticmethod
    def _successor(old, new):
        """``new`` é a mesma pessoa que ``old`` mais à frente: está em cima dela ou
        apareceu perto (até uma altura de distância) depois que ``old`` sumiu."""
        iou, contained = _overlap(old.box, new.box)
        if iou >= 0.3 or contained >= 0.6:
            return True
        (ox, oy), (nx, ny) = _center(old.box), _center(new.box)
        height = max(1.0, old.box[3] - old.box[1])
        return new.first_seen >= old.last_seen and float(np.hypot(nx - ox, ny - oy)) <= height

    @property
    def count(self):
        return len(self.confirmed())

    def summary(self):
        states = {"new": 0, "confirmed": 0, "rejected": 0}
        for cand in self.candidates:
            if cand.state != "confirmed":
                states[cand.state] += 1
        states["confirmed"] = len(self.confirmed())
        return {"confirmed": states["confirmed"], "pending": states["new"], "rejected": states["rejected"],
                "verifications": self.verified, "rejected_total": self.rejected_total}


ALL_CAMERAS = ("all", "*", "todas")


def presence_cameras():
    return {c.strip() for c in os.getenv("UEFLUX_PRESENCE_CAMERAS", "").split(",") if c.strip()}


def presence_enabled_for(camera_id):
    """UEFLUX_PRESENCE_CAMERAS=all liga em todas; senão, só nas câmeras listadas."""
    cameras = presence_cameras()
    return bool(cameras & set(ALL_CAMERAS)) or camera_id in cameras


def presence_total_excluded():
    """Câmeras que contam presentes mas ficam fora do total do evento
    (ex.: uma câmera que olha a mesma área de outra)."""
    return {c.strip() for c in os.getenv("UEFLUX_PRESENCE_TOTAL_EXCLUDE", "").split(",") if c.strip()}


def summarize_presence(cameras, now=None, excluded=(), stale_seconds=10.0):
    """Total de pessoas no evento = soma dos presentes confirmados de cada câmera.

    ``cameras``: métricas de cada câmera (``PortalWorker.metrics()``). Entra no
    total só câmera processando, com varredura dos últimos ``stale_seconds``
    e fora de ``excluded``. As outras aparecem na lista com o motivo.
    """
    now = time.time() if now is None else now
    excluded = set(excluded)
    rows, total, counted = [], 0, 0
    for cam in cameras:
        presence = cam.get("presence")
        if presence is None:
            continue
        people = int(cam.get("people_present") or 0)
        last_scan = presence.get("last_scan_at")
        if cam.get("status") != "processing" or not cam.get("running"):
            reason = "câmera sem vídeo"
        elif last_scan is None or now - last_scan > stale_seconds:
            reason = "sem varredura recente"
        elif cam.get("camera_id") in excluded:
            reason = "fora do total (mesma área de outra câmera)"
        else:
            reason = None
        in_total = reason is None
        if in_total:
            total += people
            counted += 1
        rows.append({"camera_id": cam.get("camera_id"), "people_present": people, "in_total": in_total,
                     "reason": reason, "pending": presence.get("pending", 0),
                     "rejected": presence.get("rejected", 0), "scan_ms": presence.get("scan_ms"),
                     "last_scan_at": last_scan})
    rows.sort(key=lambda row: (-row["people_present"], str(row["camera_id"])))
    return {"total": total, "cameras_counted": counted, "cameras_with_presence": len(rows),
            "updated_at": now, "cameras": rows,
            "note": "Soma das pessoas confirmadas em cada câmera; quem aparece em duas câmeras ao mesmo tempo conta duas vezes."}


class PresenceMonitor:
    """Liga detecção por blocos, persistência e verificação para uma câmera."""

    def __init__(self, detect_engine, verify_engine=None, rows=2, cols=3, overlap=0.25, interval=1.0,
                 detect_conf=0.25, verify_conf=0.3, verify_min_crop=128, contain_threshold=0.85,
                 counter=None, labels=None):
        self.detect_engine = detect_engine
        self.contain_threshold = float(contain_threshold)
        self.verify_engine = verify_engine
        self.verify_min_crop = int(verify_min_crop)
        self.rows, self.cols, self.overlap = rows, cols, overlap
        self.interval = max(0.2, float(interval))
        self.detect_conf = float(detect_conf)
        self.verify_conf = float(verify_conf)
        self.counter = counter or PresenceCounter()
        self.labels = labels or {}
        self.lock = threading.Lock()
        self.next_scan = 0.0
        self.scans = 0
        self.last_detections = 0
        self.last_scan_ms = 0.0
        self.last_scan_at = None  # time.time() da última varredura concluída
        self.last_error = None
        self._pending = None
        self._wake = threading.Event()
        self._stopped = threading.Event()
        self._thread = None

    @classmethod
    def from_env(cls, device):
        from app.vision.batch_inference import get_shared_engine

        half = str(device) != "cpu"
        detect_model = os.getenv("UEFLUX_PRESENCE_MODEL", "/app/models/yolo26s.pt")
        verify_model = os.getenv("UEFLUX_PRESENCE_VERIFY_MODEL", "/app/models/yolo26m.pt").strip()
        rows, cols = (int(v) for v in os.getenv("UEFLUX_PRESENCE_TILES", "3x4").lower().split("x"))
        detect = get_shared_engine(detect_model, device, int(os.getenv("UEFLUX_PRESENCE_SIZE", "640")),
                                   half=half, max_batch=rows * cols + 1)
        verify = None
        if verify_model and verify_model.lower() not in ("0", "off", "none", "nao"):
            verify = get_shared_engine(verify_model, device, 320, half=half, max_batch=8)
        counter = PresenceCounter(
            window=int(os.getenv("UEFLUX_PRESENCE_WINDOW", "5")),
            min_hits=int(os.getenv("UEFLUX_PRESENCE_MIN_HITS", "3")),
            forget_seconds=float(os.getenv("UEFLUX_PRESENCE_FORGET_SECONDS", "12")),
            trust_conf=float(os.getenv("UEFLUX_PRESENCE_TRUST_CONF", "0.6")),
            reverify_seconds=float(os.getenv("UEFLUX_PRESENCE_REVERIFY_SECONDS", "5")),
            mobile_forget_seconds=float(os.getenv("UEFLUX_PRESENCE_MOBILE_FORGET_SECONDS", "3")),
        )
        return cls(detect, verify, rows=rows, cols=cols,
                   interval=float(os.getenv("UEFLUX_PRESENCE_INTERVAL", "1.0")),
                   detect_conf=float(os.getenv("UEFLUX_PRESENCE_CONF", "0.25")),
                   verify_conf=float(os.getenv("UEFLUX_PRESENCE_VERIFY_CONF", "0.3")),
                   verify_min_crop=int(os.getenv("UEFLUX_PRESENCE_VERIFY_MIN_CROP", "128")),
                   contain_threshold=float(os.getenv("UEFLUX_PRESENCE_CONTAIN", "0.85")),
                   counter=counter,
                   labels={"detect_model": os.path.basename(detect_model),
                           "verify_model": os.path.basename(verify_model) if verify else None})

    def due(self, now):
        return now >= self.next_scan

    def start(self):
        """Varre em segundo plano: o vídeo da câmera nunca espera pela varredura."""
        if self._thread is None or not self._thread.is_alive():
            self._stopped.clear()
            self._thread = threading.Thread(target=self._run, name="ueflux-presence", daemon=True)
            self._thread.start()
        return self

    def stop(self, timeout=3.0):
        self._stopped.set()
        self._wake.set()
        if self._thread is not None:
            self._thread.join(timeout=timeout)

    def offer(self, img, now=None):
        """Entrega o quadro atual se estiver na hora de varrer. Custa uma cópia por
        intervalo; nos outros quadros não faz nada. Devolve True se aceitou."""
        now = time.monotonic() if now is None else now
        if self._pending is not None or not self.due(now):
            return False
        self.next_scan = now + self.interval
        self._pending = img.copy()  # o worker desenha por cima do quadro depois
        self._wake.set()
        return True

    def _run(self):
        while not self._stopped.is_set():
            self._wake.wait(timeout=1.0)
            self._wake.clear()
            img, self._pending = self._pending, None
            if img is None:
                continue
            try:
                self.scan(img)
                self.last_error = None
            except Exception as exc:
                self.last_error = f"{type(exc).__name__}: {exc}"

    def detect(self, img):
        """Caixas e confianças das pessoas no quadro, já sem repetidas."""
        height, width = img.shape[:2]
        tiles = tile_grid(width, height, self.rows, self.cols, self.overlap)
        futures = [self.detect_engine.submit(img[y:y + h, x:x + w], self.detect_conf) for x, y, w, h in tiles]
        futures.append(self.detect_engine.submit(img, self.detect_conf))
        boxes, scores = [], []
        for index, future in enumerate(futures):
            result = future.result(timeout=15)
            if result.boxes is None or len(result.boxes) == 0:
                continue
            xyxy = result.boxes.xyxy.float().cpu().numpy()
            conf = result.boxes.conf.float().cpu().numpy()
            tile = tiles[index] if index < len(tiles) else None
            for box, score in zip(xyxy, conf):
                if tile is not None:
                    box = box + np.array([tile[0], tile[1], tile[0], tile[1]], dtype=float)
                    if touches_inner_edge(box, tile, width, height):
                        continue
                boxes.append(box)
                scores.append(float(score))
        if not boxes:
            return np.zeros((0, 4)), np.zeros(0)
        boxes, scores = np.asarray(boxes), np.asarray(scores)
        keep = merge_boxes(boxes, scores, contain_threshold=self.contain_threshold)
        return boxes[keep], scores[keep]

    def verify(self, img, boxes):
        """O segundo modelo precisa ver uma pessoa no lugar do candidato.

        O recorte leva contexto em volta (pelo menos ``VERIFY_MIN_CROP`` px):
        uma pessoa de 25x60 px ao fundo, recortada justa e ampliada, vira um
        borrão que nenhum modelo reconhece.
        """
        height, width = img.shape[:2]
        crops, regions = [], []
        for x1, y1, x2, y2 in boxes:
            bw, bh = x2 - x1, y2 - y1
            pad_x = max(0.5 * bw, (self.verify_min_crop - bw) / 2)
            pad_y = max(0.3 * bh, (self.verify_min_crop - bh) / 2)
            cx1, cy1 = int(max(0, x1 - pad_x)), int(max(0, y1 - pad_y))
            cx2, cy2 = int(min(width, x2 + pad_x)), int(min(height, y2 + pad_y))
            crops.append(img[cy1:cy2, cx1:cx2])
            regions.append((x1 - cx1, y1 - cy1, x2 - cx1, y2 - cy1))
        futures = [self.verify_engine.submit(crop, self.verify_conf) for crop in crops]
        answers = []
        for future, (rx1, ry1, rx2, ry2) in zip(futures, regions):
            result = future.result(timeout=15)
            ok = False
            if result.boxes is not None and len(result.boxes) > 0:
                for bx1, by1, bx2, by2 in result.boxes.xyxy.float().cpu().numpy():
                    cx, cy = (bx1 + bx2) / 2, (by1 + by2) / 2
                    if rx1 <= cx <= rx2 and ry1 <= cy <= ry2 and (by2 - by1) >= 0.4 * (ry2 - ry1):
                        ok = True
                        break
            answers.append(ok)
        return answers

    def scan(self, img, now=None):
        now = time.monotonic() if now is None else now
        started = time.perf_counter()
        boxes, scores = self.detect(img)
        verify = (lambda candidates: self.verify(img, candidates)) if self.verify_engine is not None else None
        with self.lock:
            confirmed = self.counter.update(boxes, scores, now, verify=verify)
            self.scans += 1
            self.last_detections = len(boxes)
            self.last_scan_ms = round((time.perf_counter() - started) * 1000, 1)
            self.last_scan_at = time.time()
            self.next_scan = max(self.next_scan, now + self.interval)
        return confirmed

    @property
    def count(self):
        with self.lock:
            return self.counter.count

    def confirmed_boxes(self):
        with self.lock:
            return [c.box.copy() for c in self.counter.confirmed()]

    def stats(self):
        with self.lock:
            data = self.counter.summary()
            data.update({"people_present": data["confirmed"], "detections_last_scan": self.last_detections,
                         "scans": self.scans, "scan_ms": self.last_scan_ms, "interval_s": self.interval,
                         "last_scan_at": self.last_scan_at, "error": self.last_error,
                         "tiles": f"{self.rows}x{self.cols}", **self.labels})
            return data
