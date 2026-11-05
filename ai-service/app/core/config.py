from pydantic_settings import BaseSettings
from typing import List
from pathlib import Path

class Settings(BaseSettings):
    APP_NAME: str = "UEFlux IA"
    APP_ENV: str = "development"
    DEBUG: bool = True
    HOST: str = "0.0.0.0"
    PORT: int = 8000

    DATABASE_URL: str = "sqlite+aiosqlite:///./data/ueflux.db"

    SNAPSHOTS_DIR: str = "./data/snapshots"
    ENABLE_SNAPSHOTS: bool = True

    YOLO_MODEL: str = "yolo11n-seg.pt"
    DETECTION_CONFIDENCE: float = 0.45
    TRACKER_TYPE: str = "bytetrack"
    DEVICE: str = "cpu"

    CORS_ORIGINS: List[str] = ["http://localhost:3000", "http://localhost:5173"]

    class Config:
        env_file = ".env"
        extra = "ignore"

settings = Settings()

# Ensure directories exist
Path(settings.SNAPSHOTS_DIR).mkdir(parents=True, exist_ok=True)
