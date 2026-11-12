import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../services/prisma.js';
import { broadcastEvent } from '../websocket/socket.js';
import { DEFAULT_TIMEZONE, isValidTimezone } from '../services/timezone.js';
import {
  computeCoverage, computeSummary, computeTotals, getActiveEvent, sampleOccupancy,
} from '../services/monitoring.js';
import { notifyEventChanged } from '../services/aiService.js';

export const monitoredEventsRouter = Router();

const isoDate = z.string().datetime({ offset: true }).transform((v) => new Date(v));

const createSchema = z.object({
  name: z.string().trim().min(1).max(160),
  location: z.string().trim().max(200).optional(),
  timezone: z.string().refine(isValidTimezone, 'Fuso horário inválido').default(DEFAULT_TIMEZONE),
  startsAt: isoDate,
  endsAt: isoDate,
  initialOccupancy: z.number().int().min(0).default(0),
  cameras: z.array(z.object({ cameraId: z.string(), area: z.string().max(120).optional() })).default([]),
}).refine((v) => v.endsAt > v.startsAt, { message: 'O encerramento precisa ser depois do início', path: ['endsAt'] });

const updateSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  location: z.string().trim().max(200).nullable().optional(),
  timezone: z.string().refine(isValidTimezone, 'Fuso horário inválido').optional(),
  startsAt: isoDate.optional(),
  endsAt: isoDate.optional(),
  initialOccupancy: z.number().int().min(0).optional(),
  cameras: z.array(z.object({ cameraId: z.string(), area: z.string().max(120).optional() })).optional(),
});

const adjustmentSchema = z.object({
  delta: z.number().int().refine((v) => v !== 0, 'O ajuste não pode ser zero'),
  reason: z.string().trim().min(3).max(300),
  operator: z.string().trim().max(120).optional(),
});

const withCameras = { cameras: { include: { camera: { select: { id: true, name: true, location: true, status: true } } } } };

function badRequest(res: any, error: unknown) {
  if (error instanceof z.ZodError) return res.status(400).json({ error: 'Dados inválidos', issues: error.issues });
  return res.status(500).json({ error: (error as Error).message });
}

monitoredEventsRouter.get('/', async (req, res) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : undefined;
    const events = await prisma.monitoredEvent.findMany({
      where: status && ['PLANNED', 'ACTIVE', 'CLOSED'].includes(status) ? { status: status as any } : undefined,
      orderBy: { startsAt: 'desc' },
      include: withCameras,
    });
    return res.json(events);
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.get('/active', async (_req, res) => {
  try {
    const event = await getActiveEvent();
    if (!event) return res.json(null);
    const full = await prisma.monitoredEvent.findUnique({ where: { id: event.id }, include: withCameras });
    return res.json(full);
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.post('/', async (req, res) => {
  try {
    const data = createSchema.parse(req.body);
    const event = await prisma.monitoredEvent.create({
      data: {
        name: data.name,
        location: data.location,
        timezone: data.timezone,
        startsAt: data.startsAt,
        endsAt: data.endsAt,
        initialOccupancy: data.initialOccupancy,
        cameras: { create: data.cameras.map((c) => ({ cameraId: c.cameraId, area: c.area })) },
      },
      include: withCameras,
    });
    return res.status(201).json(event);
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.get('/:id', async (req, res) => {
  try {
    const event = await prisma.monitoredEvent.findUnique({ where: { id: req.params.id }, include: withCameras });
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    return res.json(event);
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.patch('/:id', async (req, res) => {
  try {
    const data = updateSchema.parse(req.body);
    const event = await prisma.monitoredEvent.findUnique({ where: { id: req.params.id } });
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    if (event.status === 'CLOSED') return res.status(409).json({ error: 'Evento encerrado não pode ser alterado' });
    const startsAt = data.startsAt ?? event.startsAt;
    const endsAt = data.endsAt ?? event.endsAt;
    if (endsAt <= startsAt) return res.status(400).json({ error: 'O encerramento precisa ser depois do início' });
    const updated = await prisma.$transaction(async (tx) => {
      if (data.cameras) {
        await tx.monitoredEventCamera.deleteMany({ where: { eventId: event.id } });
        await tx.monitoredEventCamera.createMany({
          data: data.cameras.map((c) => ({ eventId: event.id, cameraId: c.cameraId, area: c.area })),
        });
      }
      const { cameras: _cameras, ...fields } = data;
      return tx.monitoredEvent.update({ where: { id: event.id }, data: fields, include: withCameras });
    });
    broadcastEvent('MONITORED_EVENT', updated);
    return res.json(updated);
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.post('/:id/start', async (req, res) => {
  try {
    const event = await prisma.monitoredEvent.findUnique({ where: { id: req.params.id } });
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    if (event.status !== 'PLANNED') return res.status(409).json({ error: `Evento está ${event.status}, não pode ser iniciado` });
    const active = await getActiveEvent();
    if (active) return res.status(409).json({ error: `Já existe um evento em andamento: ${active.name}`, activeEventId: active.id });
    // updateMany com condição de estado evita duas inicializações simultâneas.
    const result = await prisma.monitoredEvent.updateMany({
      where: { id: event.id, status: 'PLANNED' },
      data: { status: 'ACTIVE', startedAt: new Date() },
    });
    if (result.count === 0) return res.status(409).json({ error: 'O evento mudou de estado; recarregue' });
    const started = await prisma.monitoredEvent.findUniqueOrThrow({ where: { id: event.id }, include: withCameras });
    await sampleOccupancy(started);
    const aiNotified = await notifyEventChanged(started.id);
    broadcastEvent('MONITORED_EVENT', started);
    return res.json({ ...started, aiNotified });
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.post('/:id/close', async (req, res) => {
  try {
    const event = await prisma.monitoredEvent.findUnique({ where: { id: req.params.id } });
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    if (event.status !== 'ACTIVE') return res.status(409).json({ error: 'Só um evento em andamento pode ser encerrado' });
    const closedAt = new Date();
    await sampleOccupancy(event, closedAt);
    const result = await prisma.monitoredEvent.updateMany({
      where: { id: event.id, status: 'ACTIVE' },
      data: { status: 'CLOSED', closedAt },
    });
    if (result.count === 0) return res.status(409).json({ error: 'O evento mudou de estado; recarregue' });
    const closed = await prisma.monitoredEvent.findUniqueOrThrow({ where: { id: event.id } });
    const summary = await computeSummary(closed);
    const saved = await prisma.monitoredEvent.update({
      where: { id: event.id },
      data: { summary: JSON.parse(JSON.stringify(summary)) },
      include: withCameras,
    });
    const aiNotified = await notifyEventChanged(null);
    broadcastEvent('MONITORED_EVENT', saved);
    return res.json({ ...saved, aiNotified });
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.get('/:id/summary', async (req, res) => {
  try {
    const event = await prisma.monitoredEvent.findUnique({ where: { id: req.params.id } });
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    const summary = await computeSummary(event);
    // Depois do encerramento a retenção pode apagar os IDs internos das
    // passagens; o número de pessoas distintas fica o gravado no encerramento.
    const stored = event.summary as any;
    if (event.status === 'CLOSED' && stored?.totals?.distinctPeopleWithPassage != null) {
      summary.totals.distinctPeopleWithPassage = stored.totals.distinctPeopleWithPassage;
    }
    const coverage = event.status === 'ACTIVE' ? await computeCoverage(event) : null;
    return res.json({ event, summary, coverage });
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.get('/:id/occupancy', async (req, res) => {
  try {
    const samples = await prisma.occupancySample.findMany({
      where: { eventId: req.params.id },
      orderBy: { at: 'asc' },
      take: 5000,
    });
    return res.json(samples);
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.get('/:id/passages', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 1000);
    const cursor = req.query.cursor ? Number(req.query.cursor) : undefined;
    const passages = await prisma.accessEvent.findMany({
      where: { eventId: req.params.id },
      orderBy: { id: 'desc' },
      take: limit,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      include: { camera: { select: { name: true, location: true } }, countingLine: { select: { portalName: true } } },
    });
    return res.json(passages);
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.get('/:id/adjustments', async (req, res) => {
  try {
    return res.json(await prisma.operatorAdjustment.findMany({ where: { eventId: req.params.id }, orderBy: { at: 'asc' } }));
  } catch (error) {
    return badRequest(res, error);
  }
});

monitoredEventsRouter.post('/:id/adjustments', async (req, res) => {
  try {
    const data = adjustmentSchema.parse(req.body);
    const event = await prisma.monitoredEvent.findUnique({ where: { id: req.params.id } });
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    if (event.status !== 'ACTIVE') return res.status(409).json({ error: 'Ajustes só podem ser feitos com o evento em andamento' });
    const adjustment = await prisma.operatorAdjustment.create({ data: { eventId: event.id, ...data } });
    await sampleOccupancy(event);
    const totals = await computeTotals(event);
    broadcastEvent('METRICS_UPDATE', { eventId: event.id, totals });
    return res.status(201).json({ adjustment, totals });
  } catch (error) {
    return badRequest(res, error);
  }
});
