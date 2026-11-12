import { Router } from 'express';
import { prisma } from '../services/prisma.js';
import { broadcastEvent } from '../websocket/socket.js';
import { z } from 'zod';
import { getActiveEvent } from '../services/monitoring.js';

export const camerasRouter = Router();

const cameraSchema = z.object({
  id: z.string(),
  name: z.string(),
  location: z.string(),
  rtspUrl: z.string(),
  enabled: z.boolean().default(true),
});

camerasRouter.get('/', async (req, res) => {
  try {
    const cameras = await prisma.camera.findMany({
      orderBy: { name: 'asc' },
    });
    return res.json(cameras);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

camerasRouter.post('/', async (req, res) => {
  try {
    const data = cameraSchema.parse(req.body);
    const camera = await prisma.camera.upsert({
      where: { id: data.id },
      update: data,
      create: data,
    });
    broadcastEvent('CAMERA_STATUS', camera);
    return res.status(201).json(camera);
  } catch (error: any) {
    return res.status(400).json({ error: error.message });
  }
});

const statusSchema = z.object({
  status: z.enum(['processing', 'connecting', 'reconnecting', 'stopped', 'error']),
  error: z.string().max(500).nullable().optional(),
  at: z.string().datetime({ offset: true }).optional(),
});

const STATUS_MAP = { processing: 'ONLINE', connecting: 'WARNING', reconnecting: 'WARNING', stopped: 'OFFLINE', error: 'OFFLINE' } as const;

// Chamado pela IA quando o estado de processamento de uma câmera muda.
// Grava só transições, para registrar perda de cobertura sem crescer a cada segundo.
camerasRouter.post('/:id/status', async (req, res) => {
  try {
    const data = statusSchema.parse(req.body);
    const camera = await prisma.camera.findUnique({ where: { id: req.params.id } });
    if (!camera) return res.status(404).json({ error: 'Câmera não cadastrada' });
    const at = data.at ? new Date(data.at) : new Date();
    const last = await prisma.cameraStatusLog.findFirst({ where: { cameraId: camera.id }, orderBy: { at: 'desc' } });
    const changed = !last || last.status !== data.status || (last.error ?? null) !== (data.error ?? null);
    const active = await getActiveEvent();
    if (changed) {
      await prisma.cameraStatusLog.create({
        data: { cameraId: camera.id, eventId: active?.id ?? null, at, status: data.status, error: data.error ?? null },
      });
    }
    const mapped = STATUS_MAP[data.status];
    if (camera.status !== mapped) {
      const updated = await prisma.camera.update({ where: { id: camera.id }, data: { status: mapped } });
      broadcastEvent('CAMERA_STATUS', updated);
    }
    return res.json({ success: true, logged: changed, status: mapped });
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Dados inválidos', issues: error.issues });
    return res.status(500).json({ error: error.message });
  }
});

camerasRouter.get('/:id/status-log', async (req, res) => {
  try {
    const where: any = { cameraId: req.params.id };
    if (typeof req.query.eventId === 'string') where.eventId = req.query.eventId;
    return res.json(await prisma.cameraStatusLog.findMany({ where, orderBy: { at: 'desc' }, take: 500 }));
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});
