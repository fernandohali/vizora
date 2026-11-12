FROM python:3.10-slim

WORKDIR /app

# Instalar dependências de sistema para OpenCV e ffmpeg
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 \
    libglib2.0-0 \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .

# Variante do PyTorch: cu130 (GPU NVIDIA, driver >= 580) ou cpu.
#   docker compose build --build-arg TORCH_VARIANT=cpu ai-service
ARG TORCH_VARIANT=cu130
RUN pip install --no-cache-dir torch==2.14.1 torchvision==0.29.1 --index-url https://download.pytorch.org/whl/${TORCH_VARIANT} --extra-index-url https://pypi.org/simple
RUN pip install --no-cache-dir -r requirements.txt

# Model weights are supplied through the compose volume at runtime. Keeping model
# downloads out of the image build avoids exhausting the small Docker build disk.

COPY . .

EXPOSE 8000

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
