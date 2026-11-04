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
    await prisma.camera.createMany({
      data: [
        { id: 'cam-porta-1', name: 'Porta 1', location: 'IP 10.1.1.128', rtspUrl: '', enabled: false, status: 'OFFLINE' },
        { id: 'cam-porta-2', name: 'Porta 2', location: 'IP 10.1.1.131', rtspUrl: '', enabled: false, status: 'OFFLINE' },
        { id: 'cam-porta-3', name: 'Porta 3', location: 'IP 10.1.1.130', rtspUrl: '', enabled: false, status: 'OFFLINE' },
      ],
      skipDuplicates: true,
    });
  } catch (error) {
    console.warn('[UEFlux IA Backend] Aviso ao inicializar câmeras no banco:', error);
  }
}

server.listen(config.port, async () => {
  console.log(`[UEFlux IA Backend] Servidor rodando na porta ${config.port}`);
  console.log(`[UEFlux IA Backend] Snapshots em: ${config.snapshotsDir}`);
  await initDatabase();
});
