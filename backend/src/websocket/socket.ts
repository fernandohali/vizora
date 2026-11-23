import { Server as SocketIOServer } from 'socket.io';
import { Server as HttpServer } from 'http';

let io: SocketIOServer | null = null;

export const initWebSocket = (server: HttpServer, origins: string[]) => {
  io = new SocketIOServer(server, {
    cors: {
      origin: origins,
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  io.on('connection', (socket) => {
    console.log(`[WebSocket] Cliente conectado: ${socket.id}`);

    socket.on('disconnect', () => {
      console.log(`[WebSocket] Cliente desconectado: ${socket.id}`);
    });
  });

  return io;
};

export const broadcastEvent = (
  eventType:
    | 'ACCESS_EVENT'
    | 'METRICS_UPDATE'
    | 'CAMERA_STATUS'
    | 'PERSON_DISMISSED'
    | 'DATA_RESET'
    | 'MONITORED_EVENT'
    | 'COUNTING_LINE'
    | 'OCCUPANCY_UPDATED'
    | 'BIOMETRIC_PERSON_UPDATED'
    | 'BIOMETRIC_VERIFICATION_UPDATED'
    | 'BIOMETRIC_PERSON_MERGED',
  data: any,
) => {
  if (io) {
    io.emit(eventType, data);
  }
};
