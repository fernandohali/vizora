import http from 'http';
import { app } from './app.js';
import { config } from './config/index.js';
import { initWebSocket } from './websocket/socket.js';
import { prisma } from './services/prisma.js';

const server = http.createServer(app);

// Inicia servidor WebSocket
initWebSocket(server, config.corsOrigins);

async function initDatabase() {
  try {
    const cameraCount = await prisma.camera.count();
    if (cameraCount === 0) {
      console.log('[UEFlux IA Backend] Cadastrando câmeras padrão no banco...');
      await prisma.camera.createMany({
        data: [
          {
            id: 'cam-portao-principal',
            name: 'Portão Principal - Entrada Sul',
            location: 'Acesso sul · Entrada principal',
            rtspUrl: 'rtsp://mediamtx:8554/cam-portao-principal',
            status: 'ONLINE',
            enabled: true,
          },
          {
            id: 'cam-pavilhao-central',
            name: 'Pavilhão Central - Acesso 01',
            location: 'Acesso ao pavilhão',
            rtspUrl: 'rtsp://mediamtx:8554/cam-auditorio',
            status: 'ONLINE',
            enabled: true,
          },
        ],
      });
      console.log('[UEFlux IA Backend] Câmeras padrão cadastradas com sucesso.');
    }
  } catch (error) {
    console.warn('[UEFlux IA Backend] Aviso ao inicializar câmeras no banco:', error);
  }
}

server.listen(config.port, async () => {
  console.log(`[UEFlux IA Backend] Servidor rodando na porta ${config.port}`);
  console.log(`[UEFlux IA Backend] Snapshots em: ${config.snapshotsDir}`);
  await initDatabase();
});
