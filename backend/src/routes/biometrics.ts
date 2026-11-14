import { LegalBasisType } from '@prisma/client';
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config/index.js';
import { requireAiOrOperator, requireBiometricRole } from '../middleware/auth.js';
import {
  addAuthorizedReferenceSample,
  authorizePersonRecognition,
  getAuthorizedGallery,
  getBiometricPolicy,
  getPeopleOverview,
  getProtectedSampleFile,
  getProtectedSnapshotsDir,
  recordBiometricAudit,
  runBiometricRetentionCleanup,
  syncPersonFromAi,
  updateBiometricPolicy,
  verifyIdentityDecision,
} from '../services/biometrics.js';
import { prisma } from '../services/prisma.js';

export const biometricsRouter = Router();

const uploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, getProtectedSnapshotsDir());
  },
  filename: (req, file, cb) => {
    const ext = (path.extname(file.originalname) || '.jpg').toLowerCase();
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
    const cleanId = String(req.params.id || 'person').replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `upload_${cleanId}_${Date.now()}${safeExt}`);
  },
});

const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/jpg'];
    if (!allowed.includes(file.mimetype.toLowerCase())) {
      cb(new Error('Formato de imagem inválido. Envie JPEG, PNG ou WEBP.'));
      return;
    }
    cb(null, true);
  },
});

const legalBasisEnum = z.nativeEnum(LegalBasisType);

const aiSyncSchema = z.object({
  trackingGlobalId: z.string().min(2).max(120),
  displayCode: z.string().max(120).optional(),
  proposedState: z.enum([
    'PERSON_DETECTED',
    'FACE_DETECTED',
    'PHOTO_CAPTURED',
    'FACE_VALIDATED',
    'PROBABLE_MATCH',
    'CONFIRMED_IDENTITY',
    'UNIDENTIFIED',
  ]),
  cameraId: z.string().max(120).optional(),
  entered: z.boolean().optional(),
  passagesCount: z.number().int().min(0).optional(),
  firstSeenAt: z.string().optional(),
  lastSeenAt: z.string().optional(),
  bestQualityScore: z.number().min(0).max(1).nullable().optional(),
  bestSnapshotPath: z.string().max(400).nullable().optional(),
  sample: z
    .object({
      cameraId: z.string().min(1).max(120),
      trackerId: z.number().int().nullable().optional(),
      capturedAt: z.string().optional(),
      imagePath: z.string().max(400).nullable().optional(),
      status: z.enum(['DETECTED', 'CAPTURED', 'VALIDATED', 'REJECTED']),
      qualityScore: z.number().min(0).max(1),
      detectionScore: z.number().min(0).max(1),
      sharpness: z.number().min(0),
      resolutionW: z.number().int().min(0),
      resolutionH: z.number().int().min(0),
      brightness: z.number().min(0),
      contrast: z.number().min(0),
      headYaw: z.number(),
      headPitch: z.number(),
      headRoll: z.number(),
      occlusionScore: z.number().min(0).max(1),
      visibilityRatio: z.number().min(0).max(1),
      rejectionReasons: z.array(z.string()).optional(),
      embedding: z.array(z.number()).min(32).max(1024).nullable().optional(),
      embeddingModel: z.string().max(80).nullable().optional(),
    })
    .nullable()
    .optional(),
  match: z
    .object({
      candidatePersonId: z.string().nullable().optional(),
      candidateTrackingGlobalId: z.string().nullable().optional(),
      score: z.number().nullable().optional(),
      threshold: z.number().nullable().optional(),
      margin: z.number().nullable().optional(),
      framesEvaluated: z.number().int().min(0).optional(),
      consistencyScore: z.number().min(0).max(1).nullable().optional(),
      ambiguous: z.boolean().optional(),
      evidence: z.record(z.unknown()).optional(),
    })
    .nullable()
    .optional(),
  duplicateSuspectGroupId: z.string().max(120).nullable().optional(),
  isDuplicateSuspect: z.boolean().optional(),
});

const authorizeSchema = z.object({
  legalBasis: legalBasisEnum,
  processingPurpose: z.string().max(400).default(''),
  fullName: z.string().max(160).optional(),
  notes: z.string().max(500).optional(),
  consentExpiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  authorized: z.boolean().optional(),
});

const verifySchema = z.object({
  decision: z.enum(['CONFIRM', 'REJECT', 'KEEP_PENDING', 'MERGE_DUPLICATE', 'KEEP_SEPARATE']),
  candidatePersonId: z.string().nullable().optional(),
  fullName: z.string().max(160).optional(),
  legalBasis: legalBasisEnum.optional(),
  processingPurpose: z.string().max(400).optional(),
  reviewNote: z.string().max(600).optional(),
});

const policyPatchSchema = z.object({
  requireLegalBasis: z.boolean().optional(),
  allowAutoNominalId: z.boolean().optional(),
  retentionHoursUnidentified: z.number().int().min(1).max(720).optional(),
  retentionDaysConfirmed: z.number().int().min(1).max(1825).optional(),
  auditEnabled: z.boolean().optional(),
  calibratedConfirmThreshold: z.number().min(0.1).max(0.99).optional(),
  calibratedProbableThreshold: z.number().min(0.05).max(0.95).optional(),
  calibratedMargin: z.number().min(0).max(0.5).optional(),
  minConfirmFrames: z.number().int().min(2).max(20).optional(),
});

async function notifyAiGalleryReload() {
  if (process.env.AI_NOTIFY_DISABLED === '1') return;
  try {
    await fetch(`${config.aiServiceUrl}/face/reload-gallery`, {
      method: 'POST',
      signal: AbortSignal.timeout(1000),
    });
  } catch {}
}

biometricsRouter.get('/people', requireBiometricRole(['ADMIN', 'OPERATOR', 'VIEWER']), async (_req, res) => {
  try {
    const overview = await getPeopleOverview();
    return res.json(overview);
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

biometricsRouter.get('/people/:id', requireBiometricRole(['ADMIN', 'OPERATOR', 'VIEWER']), async (req, res) => {
  try {
    const id = req.params.id;
    const person = await prisma.personRecord.findFirst({
      where: { OR: [{ id }, { trackingGlobalId: id }] },
      include: {
        samples: {
          orderBy: [{ isReference: 'desc' }, { qualityScore: 'desc' }, { capturedAt: 'desc' }],
          select: {
            id: true,
            cameraId: true,
            trackerId: true,
            capturedAt: true,
            imagePath: true,
            status: true,
            qualityScore: true,
            detectionScore: true,
            sharpness: true,
            resolutionW: true,
            resolutionH: true,
            brightness: true,
            contrast: true,
            headYaw: true,
            headPitch: true,
            headRoll: true,
            occlusionScore: true,
            visibilityRatio: true,
            rejectionReasons: true,
            embeddingModel: true,
            isReference: true,
          },
        },
        verifications: {
          orderBy: { createdAt: 'desc' },
          include: {
            candidate: {
              select: {
                id: true,
                displayCode: true,
                fullName: true,
                bestSnapshotPath: true,
                bestQualityScore: true,
                authorizedForRecognition: true,
                legalBasis: true,
              },
            },
          },
        },
      },
    });
    if (!person) return res.status(404).json({ error: 'Registro não encontrado.' });

    const candidateList = await prisma.personRecord.findMany({
      where: {
        id: { not: person.id },
        OR: [{ authorizedForRecognition: true }, { duplicateGroupId: person.duplicateGroupId || '__none__' }],
      },
      select: {
        id: true,
        trackingGlobalId: true,
        displayCode: true,
        fullName: true,
        state: true,
        bestSnapshotPath: true,
        bestQualityScore: true,
        authorizedForRecognition: true,
        legalBasis: true,
      },
      take: 30,
    });

    await recordBiometricAudit({
      actor: req.actor,
      action: 'READ_PERSON_DETAIL',
      targetPersonId: person.id,
      legalBasis: person.legalBasis,
      outcome: 'SUCCESS',
    });

    return res.json({ person, candidateReferences: candidateList });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

biometricsRouter.post('/people/:id/authorize', requireBiometricRole(['ADMIN', 'OPERATOR']), async (req, res) => {
  try {
    const parsed = authorizeSchema.parse(req.body);
    const updated = await authorizePersonRecognition(req.actor!, req.params.id, parsed);
    void notifyAiGalleryReload();
    return res.json({ success: true, person: updated });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Dados inválidos.', issues: error.issues });
    }
    return res.status(400).json({ error: (error as Error).message });
  }
});

biometricsRouter.post('/people/:id/verify', requireBiometricRole(['ADMIN', 'OPERATOR']), async (req, res) => {
  try {
    const parsed = verifySchema.parse(req.body);
    const updated = await verifyIdentityDecision(req.actor!, req.params.id, parsed);
    void notifyAiGalleryReload();
    return res.json({ success: true, person: updated });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Decisão inválida.', issues: error.issues });
    }
    return res.status(400).json({ error: (error as Error).message });
  }
});

biometricsRouter.post(
  '/people/:id/enroll-photo',
  requireBiometricRole(['ADMIN', 'OPERATOR']),
  upload.single('photo'),
  async (req, res) => {
    const uploadedPath = req.file?.path;
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Envie uma foto facial válida.' });
      }
      let extractedEmbedding: number[] | null = null;
      let qualityScore = 0.85;

      if (process.env.AI_NOTIFY_DISABLED !== '1') {
        try {
          const buf = fs.readFileSync(req.file.path);
          const form = new FormData();
          form.append('file', new Blob([buf], { type: req.file.mimetype }), req.file.filename);
          const aiResp = await fetch(`${config.aiServiceUrl}/face/extract-embedding`, {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(4000),
          });
          if (aiResp.ok) {
            const payload: any = await aiResp.json();
            if (payload.accepted && Array.isArray(payload.embedding)) {
              extractedEmbedding = payload.embedding.map(Number);
              if (typeof payload.quality?.quality_score === 'number') {
                qualityScore = payload.quality.quality_score;
              }
            } else if (payload && payload.accepted === false) {
              if (uploadedPath && fs.existsSync(uploadedPath)) fs.unlinkSync(uploadedPath);
              return res.status(422).json({
                error: 'A imagem enviada não atingiu qualidade biométrica mínima.',
                reasons: payload.quality?.rejection_reasons || ['low_quality'],
              });
            }
          }
        } catch {}
      }

      const result = await addAuthorizedReferenceSample(
        req.actor!,
        req.params.id,
        req.file.path,
        req.file.filename,
        {
          qualityScore,
          embedding: extractedEmbedding,
        },
      );
      void notifyAiGalleryReload();
      return res.json({ success: true, ...result });
    } catch (error) {
      if (uploadedPath && fs.existsSync(uploadedPath)) {
        try {
          fs.unlinkSync(uploadedPath);
        } catch {}
      }
      return res.status(400).json({ error: (error as Error).message });
    }
  },
);

biometricsRouter.get('/samples/:sampleId/image', requireBiometricRole(['ADMIN', 'OPERATOR', 'VIEWER']), async (req, res) => {
  try {
    const filePath = await getProtectedSampleFile(req.actor!, req.params.sampleId);
    if (!filePath) return res.status(404).json({ error: 'Imagem biométrica não encontrada.' });
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(filePath);
  } catch (error) {
    return res.status(400).json({ error: (error as Error).message });
  }
});

biometricsRouter.get('/gallery', requireAiOrOperator, async (req, res) => {
  try {
    const policy = await getBiometricPolicy();
    const gallery = await getAuthorizedGallery(req.actor!);
    return res.json({ policy, gallery });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

biometricsRouter.post('/ai-sync', requireAiOrOperator, async (req, res) => {
  try {
    const parsed = aiSyncSchema.parse(req.body);
    const updated = await syncPersonFromAi(req.actor!, parsed);
    return res.json({
      success: true,
      person: {
        id: updated.id,
        trackingGlobalId: updated.trackingGlobalId,
        displayCode: updated.displayCode,
        state: updated.state,
        authorizedForRecognition: updated.authorizedForRecognition,
        legalBasis: updated.legalBasis,
        matchedIdentityId: updated.matchedIdentityId,
        bestQualityScore: updated.bestQualityScore,
      },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Payload biométrico inválido.', issues: error.issues });
    }
    return res.status(500).json({ error: (error as Error).message });
  }
});

biometricsRouter.get('/policy', requireBiometricRole(['ADMIN', 'OPERATOR', 'VIEWER']), async (_req, res) => {
  try {
    const policy = await getBiometricPolicy();
    return res.json({ policy });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

biometricsRouter.put('/policy', requireBiometricRole(['ADMIN']), async (req, res) => {
  try {
    const patch = policyPatchSchema.parse(req.body);
    const policy = await updateBiometricPolicy(req.actor!, patch);
    void notifyAiGalleryReload();
    return res.json({ success: true, policy });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Política inválida.', issues: error.issues });
    }
    return res.status(500).json({ error: (error as Error).message });
  }
});

biometricsRouter.get('/audit', requireBiometricRole(['ADMIN', 'OPERATOR']), async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 300);
    const logs = await prisma.biometricAuditLog.findMany({
      orderBy: { at: 'desc' },
      take: limit,
    });
    return res.json({ logs });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

biometricsRouter.post('/retention/run', requireBiometricRole(['ADMIN']), async (req, res) => {
  try {
    const result = await runBiometricRetentionCleanup(req.actor);
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(500).json({ error: (error as Error).message });
  }
});

