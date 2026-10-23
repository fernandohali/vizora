import { Router } from 'express';
import { prisma } from '../services/prisma.js';
import { broadcastEvent } from '../websocket/socket.js';
import { z } from 'zod';

export const eventsRouter = Router();

const createEventSchema = z.object({
  cameraId: z.string(),
  trackerId: z.number().optional(),
  eventType: z.enum(['ENTRY', 'EXIT']),
  confidence: z.number().optional(),
  snapshotPath: z.string().optional(),
  timestamp: z.string().optional(),
});

// Endpoint chamado pelo AI Service (Python) ao detectar cruzamento de linha
eventsRouter.post('/', async (req, res) => {
  try {
    const data = createEventSchema.parse(req.body);

    const event = await prisma.accessEvent.create({
      data: {
        cameraId: data.cameraId,
        trackerId: data.trackerId,
        eventType: data.eventType,
        confidence: data.confidence,
        snapshotPath: data.snapshotPath,
        timestamp: data.timestamp ? new Date(data.timestamp) : new Date(),
      },
      include: {
        camera: {
          select: { name: true, location: true },
        },
      },
    });

    // Transmite instantaneamente para todos os navegadores conectados
    broadcastEvent('ACCESS_EVENT', event);

    return res.status(201).json({ success: true, event });
  } catch (error: any) {
    console.error('Erro ao registrar evento de acesso:', error);
    return res.status(400).json({ success: false, error: error.message });
  }
});

// Listagem paginada para o histórico do Dashboard
eventsRouter.get('/', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    const cameraId = req.query.cameraId as string | undefined;

    const events = await prisma.accessEvent.findMany({
      where: cameraId ? { cameraId } : undefined,
      take: limit,
      orderBy: { timestamp: 'desc' },
      include: {
        camera: { select: { name: true, location: true } },
      },
    });

    return res.json(events);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});
