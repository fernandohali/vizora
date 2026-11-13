# Inferência na GPU NVIDIA

## Requisitos
- Driver NVIDIA ≥ 580 no host (`nvidia-smi` funcionando). Servidor da UESB: RTX 4060, driver 595.
- Docker com o runtime `nvidia`. O Docker instalado por snap já traz esse runtime;
  com o Docker do apt, instale o NVIDIA Container Toolkit e rode
  `nvidia-ctk runtime configure --runtime=docker`.

No Docker snap, `--gpus all` não funciona (erro "invoking the NVIDIA Container
Runtime Hook directly ... is not supported"); use `runtime: nvidia`.

## Imagem
O `ai-service/Dockerfile` instala o PyTorch `cu130` por padrão. Para uma máquina sem
GPU NVIDIA:

```bash
docker compose build --build-arg TORCH_VARIANT=cpu ai-service
```

## Compose (só na máquina com GPU)
Não fica no `docker-compose.yml` versionado porque quebraria máquinas sem NVIDIA.
Acrescente ao `docker-compose.override.yml` local:

```yaml
services:
  ai-service:
    runtime: nvidia
    environment:
      NVIDIA_VISIBLE_DEVICES: all
      NVIDIA_DRIVER_CAPABILITIES: compute,utility,video
      UEFLUX_DEVICE: auto
```

## Comportamento
- `UEFLUX_DEVICE=auto` (padrão): usa `cuda:0` se o PyTorch enxergar a GPU; senão CPU.
  `UEFLUX_DEVICE=cpu` força a CPU.
- Na GPU, um modelo `*_openvino_model` (só CPU) é trocado pelos pesos `.pt`
  equivalentes em `UEFLUX_GPU_MODEL` (padrão `/app/models/yolo11n-seg.pt`) e roda em FP16.
- O encoder de aparência (ResNet18) também vai para a GPU.
- `GET /portal/{id}/status` mostra `device` e `inference_provider`.

## Inferência em lote (opcional)
Desligada por padrão. Ligada, todas as câmeras dividem **um único modelo** na GPU:
cada câmera envia o quadro a uma fila e um worker de inferência roda microbatches
(`app/vision/batch_inference.py`). Só esse worker chama `predict`, porque a
Ultralytics não recomenda compartilhar o mesmo modelo entre threads.

```yaml
services:
  ai-service:
    environment:
      UEFLUX_BATCH_INFERENCE: "1"   # liga (só tem efeito com GPU)
      UEFLUX_BATCH_MAX: "4"         # quadros por lote
      UEFLUX_BATCH_WAIT_MS: "4"     # espera máxima por quadros de outras câmeras
      UEFLUX_GPU_MODEL: /app/models/yolo26n-seg.pt  # opcional: trocar o modelo
```

- O rastreamento (ByteTrack), as linhas de contagem e o ReID continuam por câmera.
- O lote roda com a menor confiança pedida; cada câmera recebe o resultado filtrado
  pela própria confiança.
- `GET /portal/{id}/status` mostra `batch_inference` (lotes, tamanho médio, tempo
  do lote, espera na fila e erros).
- Um modelo só de detecção (`yolo26n.pt`) não tem máscaras: o pé passa a ser a base
  da caixa. Um modelo `-seg` mantém o cálculo pela máscara.

## Medir
```bash
BENCH_IMAGE=quadro.jpg BENCH_DEVICE=cuda:0 python tests/bench_inference.py
```

Lote 1, 2, 4 e 7, direto e com 7 câmeras simuladas pelo motor compartilhado:

```bash
BENCH_RTSP=rtsp://127.0.0.1:8554/cam1,rtsp://127.0.0.1:8554/cam2 \
BENCH_MODEL=yolo26n.pt python tests/bench_batch_inference.py
```
