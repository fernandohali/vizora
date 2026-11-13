import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../services/prisma.js';
import { getActiveEvent } from '../services/monitoring.js';
import { DEFAULT_TIMEZONE, startOfLocalDay } from '../services/timezone.js';
import { computeOccupancy, loadAreaConfig, saveAreaConfig, SITE_AREA } from '../services/occupancy.js';
import { broadcastEvent } from '../websocket/socket.js';

export const occupancyRouter = Router();

async function currentReport() {
  const event = await getActiveEvent();
  const dayStart = startOfLocalDay(new Date(), event?.timezone ?? DEFAULT_TIMEZONE);
  return computeOccupancy(event, dayStart);
}

occupancyRouter.get('/', async (_req, res) => {
  try {
    return res.json(await currentReport());
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

const roleSchema = z.object({
  role: z.enum(['site', 'area', 'none']),
  area: z.string().trim().min(1).max(60).optional(),
}).refine((v) => v.role !== 'area' || Boolean(v.area), { message: 'Informe o nome da área', path: ['area'] });

// Define para qual área uma câmera conta (portão do local, porta de área interna ou nenhuma).
occupancyRouter.put('/cameras/:id', async (req, res) => {
  try {
    const data = roleSchema.parse(req.body);
    const camera = await prisma.camera.findUnique({ where: { id: req.params.id } });
    if (!camera) return res.status(404).json({ error: 'Câmera não cadastrada' });
    const cfg = loadAreaConfig();
    cfg.cameras[camera.id] = data.role === 'area' ? { role: 'area', area: data.area } : { role: data.role };
    saveAreaConfig(cfg);
    const report = await currentReport();
    broadcastEvent('OCCUPANCY_UPDATED', { reason: 'config' });
    return res.json(report);
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues[0]?.message ?? 'Dados inválidos', issues: error.issues });
    return res.status(500).json({ error: error.message });
  }
});

const setSchema = z.object({
  area: z.string().trim().min(1).max(60).default(SITE_AREA),
  value: z.number().int().min(0).max(100000),
  reason: z.string().trim().min(3).max(200),
  operator: z.string().trim().max(80).optional(),
});

// "Agora há N pessoas aqui": corrige a ocupação a partir deste instante.
// O histórico de correções fica guardado; passagens não são alteradas.
occupancyRouter.post('/set', async (req, res) => {
  try {
    const data = setSchema.parse(req.body);
    const cfg = loadAreaConfig();
    if (data.area !== SITE_AREA && !Object.values(cfg.cameras).some((c) => c.role === 'area' && c.area === data.area)) {
      return res.status(404).json({ error: 'Área não encontrada' });
    }
    cfg.setPoints.push({ area: data.area, at: new Date().toISOString(), value: data.value, reason: data.reason, operator: data.operator ?? null });
    saveAreaConfig(cfg);
    const report = await currentReport();
    broadcastEvent('OCCUPANCY_UPDATED', { reason: 'set', area: data.area });
    return res.status(201).json(report);
  } catch (error: any) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues[0]?.message ?? 'Dados inválidos', issues: error.issues });
    return res.status(500).json({ error: error.message });
  }
});

occupancyRouter.get('/set-points', (_req, res) => {
  const cfg = loadAreaConfig();
  return res.json([...cfg.setPoints].reverse().slice(0, 200));
});
