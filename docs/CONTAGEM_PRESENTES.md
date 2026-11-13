# Contagem de presentes

Conta quantas pessoas estão no ambiente agora, inclusive sentadas (auditório,
área de espera). É diferente da contagem de passagens, que só conta quem cruza
as linhas e descarta quem fica parado.

Código: `ai-service/app/vision/presence.py`.

## Como garante que é pessoa
Uma varredura por segundo, em três etapas:

1. **Detecção por blocos**: o quadro é dividido em blocos sobrepostos (padrão
   3×4) e o quadro inteiro também é analisado. Pessoas pequenas ao fundo passam
   a ser vistas. Caixas cortadas na borda de um bloco são descartadas, e caixas
   repetidas da mesma pessoa são unidas.
2. **Persistência**: o candidato precisa aparecer em 3 das últimas 5 varreduras.
   Algo que aparece num quadro só não conta.
3. **Confirmação**: com confiança alta (≥ 0,6) já conta. Senão, um segundo modelo
   maior (`yolo26m`) analisa o recorte com contexto em volta e precisa concordar.
   Recusados são checados de novo a cada 5 s.

Uma pessoa confirmada continua contando por até 12 s sem ser vista (alguém
encoberto por outra pessoa), depois sai da conta.

## Ligar
Os pesos ficam em `ai-service/models` (fora do Git):

```bash
cp yolo26s.pt yolo26m.pt ai-service/models/
```

No `docker-compose.override.yml`, no `ai-service`:

```yaml
      UEFLUX_PRESENCE_CAMERAS: "cam-extra-70d7"   # câmeras separadas por vírgula
```

Com isso o vídeo da câmera mostra `PRESENTES: N` e caixas finas nas pessoas
confirmadas. `GET /portal/{id}/status` traz `people_present`, `presence`
(confirmadas, aguardando, recusadas, tempo da varredura) e `presence_error`.
Se a contagem de presentes falhar, a contagem de passagens continua normal.

## Ajustes
| Variável | Padrão | Efeito |
|---|---|---|
| `UEFLUX_PRESENCE_MODEL` | `/app/models/yolo26s.pt` | detector |
| `UEFLUX_PRESENCE_VERIFY_MODEL` | `/app/models/yolo26m.pt` | segundo modelo (`off` desliga) |
| `UEFLUX_PRESENCE_TILES` | `3x4` | grade de blocos |
| `UEFLUX_PRESENCE_INTERVAL` | `1.0` | segundos entre varreduras |
| `UEFLUX_PRESENCE_MIN_HITS` / `_WINDOW` | `3` / `5` | persistência |
| `UEFLUX_PRESENCE_TRUST_CONF` | `0.6` | confiança que dispensa o segundo modelo |
| `UEFLUX_PRESENCE_VERIFY_CONF` | `0.3` | confiança mínima do segundo modelo |
| `UEFLUX_PRESENCE_FORGET_SECONDS` | `12` | tempo até tirar quem sumiu |

## Avaliar
Grava 20 s da câmera e mostra a contagem a cada varredura; o último quadro sai
anotado (verde = confirmada, vermelho = recusada, amarelo = aguardando):

```bash
EVAL_RTSP=rtsp://... EVAL_SCANS=20 EVAL_RECORD_DIR=/out/seq EVAL_OUT=/out/presenca.jpg \
  python tests/eval_presence.py
EVAL_FRAMES_DIR=/out/seq UEFLUX_PRESENCE_TILES=2x3 python tests/eval_presence.py  # mesma gravação, outra configuração
```

Auditório (cam-extra-70d7, 1280×720, 13/11/2026): 31 confirmadas para cerca de
30 pessoas contadas à mão; a placa de acessibilidade da porta, antes detectada
como pessoa, ficou de fora. A detecção atual da câmera (384 px) via 2.
