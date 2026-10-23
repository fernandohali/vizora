from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from app.core.config import settings

app = FastAPI(
    title=settings.APP_NAME,
    description="Sistema Inteligente de Contagem e Monitoramento de Acesso de Pessoas — UESB",
    version="1.0.0"
)

# CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Servir snapshots de eventos
app.mount("/snapshots", StaticFiles(directory=settings.SNAPSHOTS_DIR), name="snapshots")

@app.get("/")
async def root():
    return {
        "sistema": settings.APP_NAME,
        "status": "online",
        "docs": "/docs"
    }

@app.get("/api/v1/stats/realtime")
async def get_realtime_stats():
    """Retorna dados consolidados em tempo real"""
    return {
        "total_entradas": 0,
        "total_saidas": 0,
        "presentes_agora": 0,
        "cameras_ativas": 0
    }

# Gerenciador de conexões WebSocket para o Dashboard em tempo real
class ConnectionManager:
    def __init__(self):
        self.active_connections: list[WebSocket] = []

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.active_connections.append(websocket)

    def disconnect(self, websocket: WebSocket):
        self.active_connections.remove(websocket)

    async def broadcast(self, message: dict):
        for connection in self.active_connections:
            await connection.send_json(message)

manager = ConnectionManager()

@app.websocket("/ws/realtime")
async def websocket_endpoint(websocket: WebSocket):
    await manager.connect(websocket)
    try:
        while True:
            # Mantém conexão aberta para receber/enviar eventos
            data = await websocket.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(websocket)
