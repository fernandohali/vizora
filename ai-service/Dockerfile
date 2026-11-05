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

COPY . .

# Export the stronger person detector once, so startup never downloads a model.
RUN python -c "from ultralytics import YOLO; YOLO('yolo11n-seg.pt').export(format='openvino', imgsz=384, device='cpu')"

EXPOSE 8000

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
