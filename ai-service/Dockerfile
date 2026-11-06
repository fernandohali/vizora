FROM python:3.10-slim

WORKDIR /app

# Instalar dependências de sistema para OpenCV e ffmpeg
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 \
    libglib2.0-0 \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .

RUN pip install --no-cache-dir torch torchvision --extra-index-url https://download.pytorch.org/whl/cpu
RUN pip install --no-cache-dir -r requirements.txt

# Export the stronger person detector once, so startup never downloads a model.
RUN python -c "from ultralytics import YOLO; YOLO('yolo11n-seg.pt').export(format='openvino', imgsz=384, device='cpu')"
RUN python -c "from torchvision.models import resnet18, ResNet18_Weights; resnet18(weights=ResNet18_Weights.DEFAULT)"

COPY . .

EXPOSE 8000

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
