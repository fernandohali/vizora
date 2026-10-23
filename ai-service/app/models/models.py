from datetime import datetime
from enum import Enum
from sqlalchemy import String, Integer, DateTime, Boolean, ForeignKey, Float
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

class Base(DeclarativeBase):
    pass

class EventType(str, Enum):
    ENTRY = "ENTRY"
    EXIT = "EXIT"

class Camera(Base):
    __tablename__ = "cameras"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    location: Mapped[str] = mapped_column(String(120), nullable=False)
    rtsp_url: Mapped[str] = mapped_column(String(255), nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

    events: Mapped[list["AccessEvent"]] = relationship("AccessEvent", back_populates="camera")

class AccessEvent(Base):
    __tablename__ = "access_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    camera_id: Mapped[str] = mapped_column(String(64), ForeignKey("cameras.id"), index=True)
    tracker_id: Mapped[int] = mapped_column(Integer, nullable=True) # ID temporário do rastreador (ByteTrack)
    event_type: Mapped[str] = mapped_column(String(10), nullable=False) # ENTRY ou EXIT
    confidence: Mapped[float] = mapped_column(Float, nullable=True)
    snapshot_path: Mapped[str] = mapped_column(String(255), nullable=True) # Caminho da imagem salva
    timestamp: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, index=True)

    camera: Mapped["Camera"] = relationship("Camera", back_populates="events")
