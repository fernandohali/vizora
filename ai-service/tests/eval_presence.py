"""Avalia a contagem de presentes numa sequência real de quadros.

Lê EVAL_SCANS quadros (um por segundo) de EVAL_RTSP, roda o PresenceMonitor
como no serviço e salva o último quadro anotado em EVAL_OUT:
verde = pessoa confirmada, vermelho = recusada, amarelo = aguardando.

EVAL_RECORD_DIR grava os quadros lidos; EVAL_FRAMES_DIR repete uma gravação,
para comparar configurações sobre a mesma sequência.

Uso dentro do ai-service:
    EVAL_RTSP=rtsp://... EVAL_OUT=/out/presenca.jpg python tests/eval_presence.py
Modelos: UEFLUX_PRESENCE_MODEL e UEFLUX_PRESENCE_VERIFY_MODEL (como no serviço).
"""
import os
import time

import cv2

from app.vision.presence import PresenceMonitor

COLORS = {"confirmed": (0, 220, 0), "rejected": (0, 0, 255), "new": (0, 220, 255)}


def live_frames(url, scans, record_dir=None):
    """Um quadro por segundo do RTSP (opcionalmente salvo em record_dir)."""
    capture = cv2.VideoCapture(url)
    next_at = time.monotonic()
    done = 0
    while done < scans:
        ok, image = capture.read()
        if not ok:
            capture.release()
            time.sleep(1)
            capture = cv2.VideoCapture(url)
            continue
        if time.monotonic() < next_at:
            continue
        next_at = time.monotonic() + 1.0
        done += 1
        if record_dir:
            os.makedirs(record_dir, exist_ok=True)
            cv2.imwrite(os.path.join(record_dir, f"{done:03}.jpg"), image, [cv2.IMWRITE_JPEG_QUALITY, 97])
        yield image
    capture.release()


def recorded_frames(folder):
    for name in sorted(n for n in os.listdir(folder) if n.endswith(".jpg")):
        yield cv2.imread(os.path.join(folder, name))


def main():
    out = os.environ.get("EVAL_OUT", "/out/presenca.jpg")
    device = os.environ.get("EVAL_DEVICE", "cuda:0")
    monitor = PresenceMonitor.from_env(device)
    if os.environ.get("EVAL_FRAMES_DIR"):
        frames = recorded_frames(os.environ["EVAL_FRAMES_DIR"])
    else:
        frames = live_frames(os.environ["EVAL_RTSP"], int(os.environ.get("EVAL_SCANS", "12")),
                             os.environ.get("EVAL_RECORD_DIR"))
    frame = None
    done = 0
    for frame in frames:
        monitor.scan(frame, now=float(done))
        done += 1
        s = monitor.stats()
        print(f"varredura {done:2}: detectadas={s['detections_last_scan']:3} confirmadas={s['confirmed']:3} "
              f"aguardando={s['pending']:3} recusadas={s['rejected']:3} tempo={s['scan_ms']:6.1f} ms")
    counted = {id(c) for c in monitor.counter.confirmed()}
    for cand in monitor.counter.candidates:
        # cinza = confirmada que não conta agora (rastro de quem andou)
        color = (150, 150, 150) if cand.state == "confirmed" and id(cand) not in counted else COLORS[cand.state]
        x1, y1, x2, y2 = (int(v) for v in cand.box)
        cv2.rectangle(frame, (x1, y1), (x2, y2), color, 2)
        cv2.putText(frame, f"{cand.max_conf:.2f}", (x1, max(10, y1 - 3)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.4, color, 1)
    s = monitor.stats()
    cv2.rectangle(frame, (0, frame.shape[0] - 40), (frame.shape[1], frame.shape[0]), (0, 0, 0), -1)
    cv2.putText(frame, f"PRESENTES: {s['confirmed']}  recusadas: {s['rejected']}  aguardando: {s['pending']}",
                (10, frame.shape[0] - 12), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (255, 255, 255), 2)
    cv2.imwrite(out, frame)
    print("resultado:", s)


if __name__ == "__main__":
    main()
