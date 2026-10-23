import { Router } from 'express';
import { prisma } from '../services/prisma.js';
import { broadcastEvent } from '../websocket/socket.js';
import { z } from 'zod';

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
