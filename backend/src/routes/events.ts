import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { Prisma } from '@prisma/client';
import { prisma } from '../services/prisma.js';
import { findEventAt, getActiveEvent } from '../services/monitoring.js';
import { broadcastEvent } from '../websocket/socket.js';
import { config } from '../config/index.js';
import { z } from 'zod';

export const eventsRouter = Router();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, config.snapshotsDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    const cleanId = String(req.params.id || 'person').replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `face_custom_${cleanId}_${Date.now()}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

const createEventSchema = z.object({
  // Gerado pela IA uma única vez por passagem; reenvios com o mesmo valor não duplicam.
  passageUid: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  cameraId: z.string(),
  trackerId: z.number().int().optional(),
  globalId: z.string().regex(/^(P-[A-F0-9]{6}-\d+|PERSON-\d{6,})$/).optional(),
  eventType: z.enum(['ENTRY', 'EXIT']),
  confidence: z.number().optional(),
  snapshotPath: z.string().optional(),
  timestamp: z.string().datetime({ offset: true }).optional(),
  countingLineId: z.string().optional(),
});

type PassageInput = z.infer<typeof createEventSchema>;
const passageInclude = { camera: { select: { name: true, location: true } } } as const;

/** Grava uma passagem de forma idempotente e a associa ao evento do instante. */
async function recordPassage(data: PassageInput) {
  if (data.passageUid) {
    const existing = await prisma.accessEvent.findUnique({ where: { passageUid: data.passageUid }, include: passageInclude });
    if (existing) return { event: existing, duplicate: true };
  }
  const at = data.timestamp ? new Date(data.timestamp) : new Date();
  const monitored = await findEventAt(at);
  let countingLineId = data.countingLineId ?? null;
  if (countingLineId && !(await prisma.countingLine.findUnique({ where: { id: countingLineId } }))) {
    countingLineId = null; // linha removida depois do cruzamento: a passagem vale mesmo assim
  }
  try {
    const event = await prisma.accessEvent.create({
      data: {
        passageUid: data.passageUid,
        cameraId: data.cameraId,
        trackerId: data.trackerId,
        globalId: data.globalId,
        validated: true,
        eventType: data.eventType,
        confidence: data.confidence,
        snapshotPath: data.snapshotPath,
        timestamp: at,
        eventId: monitored?.id ?? null,
        countingLineId,
        source: 'AI',
      },
      include: passageInclude,
    });
    return { event, duplicate: false };
  } catch (error) {
    // Dois envios simultâneos do mesmo passageUid: o segundo perde a corrida.
    if (data.passageUid && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existing = await prisma.accessEvent.findUniqueOrThrow({ where: { passageUid: data.passageUid }, include: passageInclude });
      return { event: existing, duplicate: true };
    }
    throw error;
  }
}

function passageError(res: any, error: unknown) {
  if (error instanceof z.ZodError) return res.status(400).json({ success: false, error: 'Dados inválidos', issues: error.issues });
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
    return res.status(422).json({ success: false, error: 'Câmera não cadastrada no backend' });
  }
  console.error('Erro ao registrar passagem:', error);
  return res.status(500).json({ success: false, error: (error as Error).message });
}

// Endpoint chamado pelo AI Service (Python) ao detectar cruzamento de linha
eventsRouter.post('/', async (req, res) => {
  try {
    const data = createEventSchema.parse(req.body);
    const { event, duplicate } = await recordPassage(data);
    if (!duplicate) broadcastEvent('ACCESS_EVENT', event);
    return res.status(duplicate ? 200 : 201).json({ success: true, duplicate, event });
  } catch (error) {
    return passageError(res, error);
  }
});

// Lote enviado pela fila persistente da IA após uma queda de conexão.
eventsRouter.post('/batch', async (req, res) => {
  try {
    const items = z.array(createEventSchema.required({ passageUid: true })).max(500).parse(req.body?.passages);
    const results = [];
    for (const item of items) {
      try {
        const { event, duplicate } = await recordPassage(item);
        if (!duplicate) broadcastEvent('ACCESS_EVENT', event);
        results.push({ passageUid: item.passageUid, status: duplicate ? 'duplicate' : 'created', id: event.id });
      } catch (error) {
        const fk = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003';
        results.push({ passageUid: item.passageUid, status: fk ? 'rejected' : 'error', error: (error as Error).message });
      }
    }
    return res.json({ success: true, results });
  } catch (error) {
    return passageError(res, error);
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

// Listagem consolidada de pessoas únicas salvas/identificadas
eventsRouter.get('/people', async (_req, res) => {
  try {
    const events = await prisma.accessEvent.findMany({
      where: {
        globalId: { not: null },
      },
      orderBy: { timestamp: 'desc' },
      include: {
        camera: { select: { name: true, location: true } },
      },
      take: 2000,
    });

    const peopleMap = new Map<string, any>();

    for (const ev of events) {
      if (!ev.globalId) continue;
      const personKey = ev.globalId;

      if (!peopleMap.has(personKey)) {
        peopleMap.set(personKey, {
          id: personKey,
          globalId: ev.globalId,
          trackerId: ev.trackerId || null,
          firstSeen: ev.timestamp,
          lastSeen: ev.timestamp,
          lastCamera: ev.camera?.name || ev.cameraId,
          lastCameraId: ev.cameraId,
          lastEventType: ev.eventType,
          lastSnapshot: ev.snapshotPath || null,
          confidence: ev.confidence || null,
          totalEntries: 0,
          totalExits: 0,
          history: [],
        });
      }

      const person = peopleMap.get(personKey);
      if (new Date(ev.timestamp) > new Date(person.lastSeen)) {
        person.lastSeen = ev.timestamp;
        person.lastCamera = ev.camera?.name || ev.cameraId;
        person.lastCameraId = ev.cameraId;
        person.lastEventType = ev.eventType;
        if (ev.snapshotPath) person.lastSnapshot = ev.snapshotPath;
        if (ev.confidence) person.confidence = ev.confidence;
      }
      if (new Date(ev.timestamp) < new Date(person.firstSeen)) {
        person.firstSeen = ev.timestamp;
      }
      if (ev.eventType === 'ENTRY') person.totalEntries += 1;
      if (ev.eventType === 'EXIT') person.totalExits += 1;

      if (person.history.length < 15) {
        person.history.push({
          id: ev.id,
          eventType: ev.eventType,
          timestamp: ev.timestamp,
          cameraName: ev.camera?.name || ev.cameraId,
          cameraId: ev.cameraId,
          snapshotPath: ev.snapshotPath || null,
          confidence: ev.confidence || null,
        });
      }
    }

    const people = Array.from(peopleMap.values())
      .filter((p) => p.totalEntries > 0 || p.totalExits > 0)
      .map((p) => ({
        ...p,
        entered: p.lastEventType === 'ENTRY',
        visits: p.totalEntries,
      }));

    return res.json(people);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// Upload ou atualização manual da foto do rosto de uma pessoa
eventsRouter.post('/people/:id/photo', upload.single('photo'), async (req, res) => {
  try {
    const personId = req.params.id;
    if (!req.file) {
      return res.status(400).json({ error: 'Nenhuma foto enviada' });
    }

    const snapshotPath = `/snapshots/${req.file.filename}`;

    // Atualiza todos os eventos registrados desta pessoa no banco de dados com a nova foto
    const updated = await prisma.accessEvent.updateMany({
      where: { globalId: personId },
      data: { snapshotPath },
    });

    await prisma.personRecord.updateMany({
      where: { OR: [{ id: personId }, { trackingGlobalId: personId }] },
      data: { bestSnapshotPath: snapshotPath },
    });

    // Não cria passagem quando a pessoa não tem registros: uma foto não é uma entrada.
    return res.json({ success: true, snapshotPath, linkedPassages: updated.count });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// Classificar como Objeto / Falso Positivo e arquivar para treinamento da IA
eventsRouter.post('/people/:id/mark-false-positive', async (req, res) => {
  try {
    const personId = req.params.id;
    const { reason = 'Objeto / Móvel / Não humano' } = req.body || {};

    // 1. Busca eventos e snapshots desta pessoa
    const events = await prisma.accessEvent.findMany({
      where: { globalId: personId },
    });

    // 2. Cria pasta para amostras negativas de treinamento
    const negativesDir = path.join(config.snapshotsDir, 'training_negatives');
    if (!fs.existsSync(negativesDir)) {
      fs.mkdirSync(negativesDir, { recursive: true });
    }

    const archivedSnapshots: string[] = [];

    for (const ev of events) {
      if (ev.snapshotPath) {
        const filename = path.basename(ev.snapshotPath);
        const sourcePath = path.join(config.snapshotsDir, filename);
        if (fs.existsSync(sourcePath)) {
          const destName = `neg_${personId.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}_${filename}`;
          const destPath = path.join(negativesDir, destName);
          try {
            fs.copyFileSync(sourcePath, destPath);
            archivedSnapshots.push(`/snapshots/training_negatives/${destName}`);
          } catch {}
        }
      }
    }

    // 3. Registra no arquivo de curadoria de dataset para treino da IA
    const datasetMetaFile = path.join(config.snapshotsDir, 'training_negatives.json');
    let datasetMeta: any[] = [];
    if (fs.existsSync(datasetMetaFile)) {
      try {
        datasetMeta = JSON.parse(fs.readFileSync(datasetMetaFile, 'utf8'));
      } catch {}
    }

    const newSample = {
      id: personId,
      markedAt: new Date().toISOString(),
      reason,
      snapshots: archivedSnapshots,
      eventsCount: events.length,
      lastCamera: events[0]?.cameraId || 'desconhecido',
      status: 'pending_training',
    };
    datasetMeta.push(newSample);
    fs.writeFileSync(datasetMetaFile, JSON.stringify(datasetMeta, null, 2), 'utf8');

    // 4. Remove todos os eventos registrados desta pessoa no banco de dados
    // Passagens de eventos encerrados fazem parte do histórico e não são apagadas.
    const deleteResult = await prisma.accessEvent.deleteMany({
      where: { globalId: personId, OR: [{ eventId: null }, { event: { status: { not: 'CLOSED' } } }] },
    });

    const personRec = await prisma.personRecord.findFirst({
      where: { OR: [{ id: personId }, { trackingGlobalId: personId }] },
    });
    if (personRec) {
      const remainingClosed = personRec.trackingGlobalId
        ? await prisma.accessEvent.count({ where: { globalId: personRec.trackingGlobalId } })
        : 0;
      if (remainingClosed === 0) {
        await prisma.personRecord.delete({ where: { id: personRec.id } });
      }
    }

    // 5. Notifica o ai-service para purgar a pessoa da memória em tempo real
    try {
      await fetch(`${config.aiServiceUrl}/tracking/people/${encodeURIComponent(personId)}/remove`, {
        method: 'POST',
      });
    } catch {}

    // Notifica via WebSocket que o perfil foi descartado
    broadcastEvent('PERSON_DISMISSED', { id: personId, reason, deletedEvents: deleteResult.count });

    return res.json({
      success: true,
      message: 'Objeto marcado como falso positivo e arquivado para treinamento da IA com sucesso.',
      sample: newSample,
      deletedCount: deleteResult.count,
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// Excluir pessoa e seus eventos do banco de dados
eventsRouter.delete('/people/:id', async (req, res) => {
  try {
    const personId = req.params.id;
    const personRec = await prisma.personRecord.findFirst({
      where: { OR: [{ id: personId }, { trackingGlobalId: personId }] },
    });
    const lookupGlobalId = personRec?.trackingGlobalId || personId;
    // Passagens de eventos encerrados fazem parte do histórico e não são apagadas.
    const deleteResult = await prisma.accessEvent.deleteMany({
      where: { globalId: lookupGlobalId, OR: [{ eventId: null }, { event: { status: { not: 'CLOSED' } } }] },
    });
    if (personRec) {
      const remainingClosed = personRec.trackingGlobalId
        ? await prisma.accessEvent.count({ where: { globalId: personRec.trackingGlobalId } })
        : 0;
      if (remainingClosed === 0) {
        await prisma.personRecord.delete({ where: { id: personRec.id } });
      }
    }
    try {
      await fetch(`${config.aiServiceUrl}/tracking/people/${encodeURIComponent(lookupGlobalId)}/remove`, {
        method: 'POST',
      });
    } catch {}
    broadcastEvent('PERSON_DISMISSED', { id: personId, deletedEvents: deleteResult.count });
    return res.json({ success: true, deletedCount: deleteResult.count });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// Limpar todos os eventos e reiniciar contadores da sessão
eventsRouter.post('/clear-test-data', async (_req, res) => {
  try {
    // Só apaga passagens de teste feitas fora de eventos monitorados.
    // O histórico de eventos (em andamento ou encerrados) nunca é apagado aqui.
    const deleteResult = await prisma.accessEvent.deleteMany({ where: { eventId: null } });
    if (await getActiveEvent()) {
      return res.json({ success: true, deletedCount: deleteResult.count, trackingReset: false,
        note: 'Há um evento em andamento: o rastreamento não foi reiniciado.' });
    }
    try {
      await fetch(`${config.aiServiceUrl}/tracking/reset`, { method: 'POST' });
    } catch {}
    broadcastEvent('DATA_RESET', { deletedEvents: deleteResult.count });
    return res.json({ success: true, deletedCount: deleteResult.count });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

// Estatísticas do dataset de treino da IA (amostras negativas de objetos e positivas)
eventsRouter.get('/training/stats', async (_req, res) => {
  try {
    const datasetMetaFile = path.join(config.snapshotsDir, 'training_negatives.json');
    let negatives: any[] = [];
    if (fs.existsSync(datasetMetaFile)) {
      try {
        negatives = JSON.parse(fs.readFileSync(datasetMetaFile, 'utf8'));
      } catch {}
    }

    const peopleWithSnaps = await prisma.accessEvent.count({
      where: { snapshotPath: { not: null } },
    });

    return res.json({
      totalNegatives: negatives.length,
      negatives: negatives.slice(-30),
      totalPositives: peopleWithSnaps,
      readyForTraining: negatives.length > 0,
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});
