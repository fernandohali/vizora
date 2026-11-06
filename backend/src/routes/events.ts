import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { prisma } from '../services/prisma.js';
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
  cameraId: z.string(),
  trackerId: z.number().optional(),
  globalId: z.string().regex(/^P-[A-F0-9]{6}-\d+$/).optional(),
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
        globalId: data.globalId,
        validated: true,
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

    if (updated.count === 0) {
      // Se não havia eventos no banco, cria registro inicial com a foto do rosto
      const firstCamera = await prisma.camera.findFirst();
      if (firstCamera) {
        await prisma.accessEvent.create({
          data: {
            cameraId: firstCamera.id,
            trackerId: 1,
            globalId: personId,
            eventType: 'ENTRY',
            confidence: 1.0,
            snapshotPath,
          },
        });
      }
    }

    return res.json({ success: true, snapshotPath });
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
    const deleteResult = await prisma.accessEvent.deleteMany({
      where: { globalId: personId },
    });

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
    const deleteResult = await prisma.accessEvent.deleteMany({
      where: { globalId: personId },
    });
    try {
      await fetch(`${config.aiServiceUrl}/tracking/people/${encodeURIComponent(personId)}/remove`, {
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
    const deleteResult = await prisma.accessEvent.deleteMany({});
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
