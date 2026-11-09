$ErrorActionPreference = "Stop"

$aiServiceDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$python = Join-Path $aiServiceDir ".venv\Scripts\python.exe"
$detectorModel = Join-Path $aiServiceDir "models\yolo11n.onnx"
$segmentModel = Join-Path $aiServiceDir "models\yolo11n-seg.onnx"

if (-not (Test-Path -LiteralPath $python)) {
    throw "Python do ambiente .venv não encontrado. Instale as dependências primeiro."
}
if (-not $env:UEFLUX_PERSON_MODEL) {
    if (Test-Path -LiteralPath $detectorModel) {
        $env:UEFLUX_PERSON_MODEL = $detectorModel
    } elseif (Test-Path -LiteralPath $segmentModel) {
        $env:UEFLUX_PERSON_MODEL = $segmentModel
    } else {
        throw "Modelo ONNX não encontrado. Execute primeiro scripts\export_rx7600_detector.py."
    }
}

$env:CORS_ORIGINS = "http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://127.0.0.1:5173"
$env:UEFLUX_INFERENCE_SIZE = "384"
$env:UEFLUX_TORCH_THREADS = "2"
$env:UEFLUX_MAX_FRAME_DIM = "1920"
$env:UEFLUX_FACE_DETECTION_INTERVAL = "2.0"
$env:SNAPSHOTS_DIR = Join-Path $env:TEMP "ueflux-snapshots"

Set-Location $aiServiceDir
& $python -m uvicorn main:app --host 127.0.0.1 --port 8001
