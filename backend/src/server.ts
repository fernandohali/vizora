import http from 'http';
import { app } from './app.js';
import { config } from './config/index.js';
import { initWebSocket } from './websocket/socket.js';
import { prisma } from './services/prisma.js';
import { startOccupancySampler } from './services/occupancySampler.js';
import { runBiometricRetentionCleanup } from './services/biometrics.js';

const server = http.createServer(app);

// Inicia servidor WebSocket
initWebSocket(server, config.corsOrigins);

async function initDatabase() {
  try {
    await prisma.camera.createMany({
      data: [
        { id: 'cam-porta-1', name: 'Porta 1', location: 'NVR - Canal 1', rtspUrl: '', enabled: false, status: 'OFFLINE' },
        { id: 'cam-porta-2', name: 'Porta 2', location: 'NVR - Canal 2', rtspUrl: '', enabled: false, status: 'OFFLINE' },
        { id: 'cam-porta-3', name: 'Porta 3', location: 'NVR - Canal 3', rtspUrl: '', enabled: false, status: 'OFFLINE' },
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
  startOccupancySampler();
  const retentionHours = Number(process.env.GLOBAL_ID_RETENTION_HOURS ?? '24');
  if (Number.isFinite(retentionHours) && retentionHours > 0) {
    const clearExpiredIds = async () => {
      try {
        // Retenção dos IDs internos: nunca apaga durante um evento em andamento.
        await prisma.accessEvent.updateMany({
          where: {
            globalId: { not: null },
            timestamp: { lt: new Date(Date.now() - retentionHours * 3600000) },
            OR: [{ eventId: null }, { event: { status: 'CLOSED' } }],
          },
          data: { globalId: null },
        });
        await runBiometricRetentionCleanup();
      } catch (error) {
        console.warn('[UEFlux IA Backend] Falha ao expirar IDs globais:', error);
      }
    };
    await clearExpiredIds();
    setInterval(() => { void clearExpiredIds(); }, 3600000).unref();
  }
});
