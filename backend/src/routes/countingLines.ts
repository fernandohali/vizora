import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../services/prisma.js';
import { broadcastEvent } from '../websocket/socket.js';
import { getActiveEvent, resolveCountingLine, scopeKeyFor } from '../services/monitoring.js';
import { validateLines, type Line } from '../services/lineGeometry.js';
import { notifyLineConfig } from '../services/aiService.js';

export const countingLinesRouter = Router();

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
const line = z.tuple([point, point]);

const upsertSchema = z.object({
  eventId: z.string().nullable().optional(), // nulo/ausente = configuração padrão da câmera
  portalName: z.string().trim().max(120).nullable().optional(),
  enabled: z.boolean().optional(),
  mode: z.enum(['ENTRY_ONLY', 'EXIT_ONLY', 'BIDIRECTIONAL']).optional(),
  invertDirection: z.boolean().optional(),
  entryLine: line.optional(),
  confirmationLine: line.optional(),
  updatedBy: z.string().trim().max(120).optional(),
});

/** Formato entregue à IA (mesmos nomes do PortalWorker). */
export function toAiConfig(l: { id: string; eventId: string | null; enabled: boolean; mode: string; invertDirection: boolean; entryLine: unknown; confirmationLine: unknown; version: number; portalName: string | null }) {
  return {
    line_id: l.id,
    event_id: l.eventId,
    portal_name: l.portalName,
    enabled: l.enabled,
    mode: l.mode,
    invert_direction: l.invertDirection,
    entry_line: l.entryLine,
    confirmation_line: l.confirmationLine,
    version: l.version,
  };
}

// Lista todas as linhas (padrão e por evento), opcionalmente filtradas.
countingLinesRouter.get('/', async (req, res) => {
  try {
    const where: any = {};
    if (typeof req.query.cameraId === 'string') where.cameraId = req.query.cameraId;
    if (typeof req.query.eventId === 'string') where.eventId = req.query.eventId;
    return res.json(await prisma.countingLine.findMany({ where, orderBy: [{ cameraId: 'asc' }, { scopeKey: 'asc' }] }));
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

// Linha efetiva de uma câmera: do evento informado (ou do evento ativo) ou a padrão.
countingLinesRouter.get('/resolve/:cameraId', async (req, res) => {
  try {
    const eventId = typeof req.query.eventId === 'string' ? req.query.eventId : (await getActiveEvent())?.id ?? null;
    const resolved = await resolveCountingLine(req.params.cameraId, eventId);
    if (!resolved) return res.status(404).json({ error: 'Câmera sem linha de contagem configurada' });
    if (req.query.format === 'ai') return res.json(toAiConfig(resolved));
    return res.json(resolved);
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

countingLinesRouter.put('/:cameraId', async (req, res) => {
  try {
    const data = upsertSchema.parse(req.body);
    const cameraId = req.params.cameraId;
    const camera = await prisma.camera.findUnique({ where: { id: cameraId } });
    if (!camera) return res.status(404).json({ error: 'Câmera não cadastrada' });
    const eventId = data.eventId ?? null;
    if (eventId) {
      const event = await prisma.monitoredEvent.findUnique({ where: { id: eventId } });
      if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
      if (event.status === 'CLOSED') return res.status(409).json({ error: 'Evento encerrado: a configuração usada fica preservada' });
    }
    const scopeKey = scopeKeyFor(eventId);
    const existing = await prisma.countingLine.findUnique({ where: { cameraId_scopeKey: { cameraId, scopeKey } } });
    // Nova linha específica do evento herda a geometria da padrão, se houver.
    const base = existing ?? (eventId ? await resolveCountingLine(cameraId, null) : null);
    const entryLine = (data.entryLine ?? base?.entryLine) as Line | undefined;
    const confirmationLine = (data.confirmationLine ?? base?.confirmationLine) as Line | undefined;
    if (!entryLine || !confirmationLine) {
      return res.status(400).json({ error: 'Informe entryLine e confirmationLine para criar a linha' });
    }
    const geometryError = validateLines(entryLine, confirmationLine);
    if (geometryError) return res.status(400).json({ error: geometryError });

    const fields = {
      portalName: data.portalName === undefined ? base?.portalName ?? null : data.portalName,
      enabled: data.enabled ?? base?.enabled ?? true,
      mode: data.mode ?? base?.mode ?? 'BIDIRECTIONAL',
      invertDirection: data.invertDirection ?? base?.invertDirection ?? false,
      entryLine,
      confirmationLine,
      updatedBy: data.updatedBy ?? null,
    };
    const saved = existing
      ? await prisma.countingLine.update({ where: { id: existing.id }, data: { ...fields, version: { increment: 1 } } })
      : await prisma.countingLine.create({ data: { cameraId, eventId, scopeKey, ...fields } });

    // Só reaplica na IA se esta linha é a efetiva agora e a mudança não veio dela.
    const active = await getActiveEvent();
    const effective = await resolveCountingLine(cameraId, active?.id ?? null);
    const fromAi = data.updatedBy === 'ai-service';
    const aiNotified = !fromAi && effective?.id === saved.id ? await notifyLineConfig(cameraId, toAiConfig(saved)) : false;
    broadcastEvent('COUNTING_LINE', saved);
    return res.json({ ...saved, aiNotified });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Dados inválidos', issues: error.issues });
    return res.status(500).json({ error: (error as Error).message });
  }
});

// Remove a linha. Passagens já registradas continuam (countingLineId vira nulo).
countingLinesRouter.delete('/:cameraId', async (req, res) => {
  try {
    const cameraId = req.params.cameraId;
    const eventId = typeof req.query.eventId === 'string' ? req.query.eventId : null;
    const existing = await prisma.countingLine.findUnique({
      where: { cameraId_scopeKey: { cameraId, scopeKey: scopeKeyFor(eventId) } },
      include: { event: true },
    });
    if (!existing) return res.status(404).json({ error: 'Linha não encontrada' });
    if (existing.event?.status === 'CLOSED') return res.status(409).json({ error: 'Evento encerrado: a configuração usada fica preservada' });
    const used = await prisma.accessEvent.count({ where: { countingLineId: existing.id } });
    if (used > 0) {
      // Preserva a configuração que gerou passagens; só desativa.
      const disabled = await prisma.countingLine.update({
        where: { id: existing.id }, data: { enabled: false, version: { increment: 1 } },
      });
      await notifyLineConfig(cameraId, toAiConfig(disabled));
      return res.json({ disabled: true, reason: 'Linha já gerou passagens; foi desativada para preservar o histórico', line: disabled });
    }
    await prisma.countingLine.delete({ where: { id: existing.id } });
    const active = await getActiveEvent();
    const fallback = await resolveCountingLine(cameraId, active?.id ?? null);
    await notifyLineConfig(cameraId, fallback ? toAiConfig(fallback) : { enabled: false, line_id: null });
    return res.json({ deleted: true });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});
