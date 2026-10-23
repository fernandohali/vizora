import http from 'http';
import { app } from './app.js';
import { config } from './config/index.js';
import { initWebSocket } from './websocket/socket.js';

const server = http.createServer(app);

// Inicia servidor WebSocket
initWebSocket(server, config.corsOrigins);

server.listen(config.port, () => {
  console.log(`[UEFlux IA Backend] Servidor rodando na porta ${config.port}`);
  console.log(`[UEFlux IA Backend] Snapshots em: ${config.snapshotsDir}`);
});
