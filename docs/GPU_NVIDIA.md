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

## Medir
```bash
BENCH_IMAGE=quadro.jpg BENCH_DEVICE=cuda:0 python tests/bench_inference.py
```
