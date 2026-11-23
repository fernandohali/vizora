import fs from 'node:fs';
import path from 'node:path';
import {
  FaceSampleStatus,
  LegalBasisType,
  PersonBiometricState,
  Prisma,
  VerificationStatus,
} from '@prisma/client';
import { config } from '../config/index.js';
import type { AuthActor } from '../middleware/auth.js';
import { broadcastEvent } from '../websocket/socket.js';
import { decryptEmbedding, encryptEmbedding, sanitizeForAudit } from './biometricCrypto.js';
import { getActiveEvent } from './monitoring.js';
import { prisma } from './prisma.js';

export const PROTECTED_SUBDIR = 'biometric_protected';

export function getProtectedSnapshotsDir(): string {
  const dir = path.join(path.resolve(config.snapshotsDir), PROTECTED_SUBDIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export async function getBiometricPolicy() {
  return prisma.biometricPolicy.upsert({
    where: { id: 'default' },
    update: {},
    create: {
      id: 'default',
      requireLegalBasis: true,
      allowAutoNominalId: false,
      retentionHoursUnidentified: Number(process.env.GLOBAL_ID_RETENTION_HOURS ?? '24') || 24,
      retentionDaysConfirmed: 90,
      auditEnabled: true,
      calibratedConfirmThreshold: 0.42,
      calibratedProbableThreshold: 0.32,
      calibratedMargin: 0.05,
      minConfirmFrames: 3,
    },
  });
}

export async function updateBiometricPolicy(
  actor: AuthActor,
  patch: Partial<{
    requireLegalBasis: boolean;
    allowAutoNominalId: boolean;
    retentionHoursUnidentified: number;
    retentionDaysConfirmed: number;
    auditEnabled: boolean;
    calibratedConfirmThreshold: number;
    calibratedProbableThreshold: number;
    calibratedMargin: number;
    minConfirmFrames: number;
  }>,
) {
  await getBiometricPolicy();
  const updated = await prisma.biometricPolicy.update({
    where: { id: 'default' },
    data: patch,
  });
  await recordBiometricAudit({
    actor,
    action: 'POLICY_UPDATE',
    outcome: 'SUCCESS',
    metadata: patch,
    forceAudit: true,
  });
  return updated;
}

export async function recordBiometricAudit(params: {
  actor?: AuthActor | null;
  action: string;
  targetPersonId?: string | null;
  legalBasis?: string | null;
  outcome: string;
  metadata?: unknown;
  forceAudit?: boolean;
}) {
  try {
    const policy = params.forceAudit ? null : await getBiometricPolicy();
    if (policy && !policy.auditEnabled) return;
    const sanitized = sanitizeForAudit(params.metadata);
    await prisma.biometricAuditLog.create({
      data: {
        actorId: params.actor?.id ?? null,
        actorRole: params.actor?.role ?? null,
        action: params.action,
        targetPersonId: params.targetPersonId ?? null,
        legalBasis: params.legalBasis ?? null,
        outcome: params.outcome,
        metadata: sanitized === undefined ? Prisma.JsonNull : (sanitized as Prisma.InputJsonValue),
      },
    });
  } catch (err) {
    console.warn('[Biometria] Falha ao registrar auditoria:', (err as Error).message);
  }
}

export interface AiSyncSampleInput {
  cameraId: string;
  trackerId?: number | null;
  capturedAt?: string;
  imagePath?: string | null;
  status: FaceSampleStatus;
  qualityScore: number;
  detectionScore: number;
  sharpness: number;
  resolutionW: number;
  resolutionH: number;
  brightness: number;
  contrast: number;
  headYaw: number;
  headPitch: number;
  headRoll: number;
  occlusionScore: number;
  visibilityRatio: number;
  rejectionReasons?: string[];
  embedding?: number[] | null;
  embeddingModel?: string | null;
}

export interface AiSyncPersonInput {
  trackingGlobalId: string;
  displayCode?: string;
  proposedState: PersonBiometricState;
  cameraId?: string;
  entered?: boolean;
  passagesCount?: number;
  firstSeenAt?: string;
  lastSeenAt?: string;
  bestQualityScore?: number | null;
  bestSnapshotPath?: string | null;
  sample?: AiSyncSampleInput | null;
  match?: {
    candidatePersonId?: string | null;
    candidateTrackingGlobalId?: string | null;
    score?: number | null;
    threshold?: number | null;
    margin?: number | null;
    framesEvaluated?: number;
    consistencyScore?: number | null;
    ambiguous?: boolean;
    evidence?: Record<string, unknown>;
  } | null;
  duplicateSuspectGroupId?: string | null;
  isDuplicateSuspect?: boolean;
}

function isConsentValid(person: {
  authorizedForRecognition: boolean;
  legalBasis: LegalBasisType;
  consentExpiresAt: Date | null;
}): boolean {
  if (!person.authorizedForRecognition || person.legalBasis === 'NONE') return false;
  if (person.consentExpiresAt && person.consentExpiresAt.getTime() < Date.now()) return false;
  return true;
}

/**
 * Sincroniza estado facial/temporal vindo do AI Service com garantias LGPD e anti-falso-positivo:
 * - Nunca promove captura única a identidade confirmada.
 * - Nunca aplica identificação nominal automática sem base legal e autorização explícita.
 * - Armazena vetores faciais somente criptografados (AES-256-GCM).
 */
export async function syncPersonFromAi(actor: AuthActor, input: AiSyncPersonInput) {
  const policy = await getBiometricPolicy();
  const displayCode = input.displayCode || input.trackingGlobalId;
  const now = new Date();
  const lastSeenAt = input.lastSeenAt ? new Date(input.lastSeenAt) : now;
  const firstSeenAt = input.firstSeenAt ? new Date(input.firstSeenAt) : now;

  let person = await prisma.personRecord.findUnique({
    where: { trackingGlobalId: input.trackingGlobalId },
  });

  if (!person) {
    person = await prisma.personRecord.create({
      data: {
        trackingGlobalId: input.trackingGlobalId,
        displayCode,
        state: 'PERSON_DETECTED',
        authorizedForRecognition: false,
        legalBasis: 'NONE',
        retentionUntil: new Date(Date.now() + policy.retentionHoursUnidentified * 3600000),
        lastCameraId: input.cameraId ?? null,
        lastSeenAt,
        firstSeenAt,
        entered: Boolean(input.entered),
        passagesCount: input.passagesCount ?? 0,
      },
    });
  }

  let createdSampleId: string | null = null;
  if (input.sample) {
    const s = input.sample;
    const encrypted = s.embedding && s.embedding.length >= 32 ? encryptEmbedding(s.embedding) : null;
    const sample = await prisma.faceSample.create({
      data: {
        personId: person.id,
        cameraId: s.cameraId,
        trackerId: s.trackerId ?? null,
        capturedAt: s.capturedAt ? new Date(s.capturedAt) : lastSeenAt,
        imagePath: s.imagePath ?? null,
        status: s.status,
        qualityScore: s.qualityScore,
        detectionScore: s.detectionScore,
        sharpness: s.sharpness,
        resolutionW: s.resolutionW,
        resolutionH: s.resolutionH,
        brightness: s.brightness,
        contrast: s.contrast,
        headYaw: s.headYaw,
        headPitch: s.headPitch,
        headRoll: s.headRoll,
        occlusionScore: s.occlusionScore,
        visibilityRatio: s.visibilityRatio,
        rejectionReasons: s.rejectionReasons ? (s.rejectionReasons as Prisma.InputJsonValue) : Prisma.JsonNull,
        embeddingEnc: encrypted,
        embeddingModel: encrypted ? (s.embeddingModel || 'sface-2021dec') : null,
        embeddingDim: encrypted && s.embedding ? s.embedding.length : null,
        isReference: false,
      },
    });
    createdSampleId = sample.id;
  }

  // Decide estado permitido respeitando política de multi-frame, base legal e intervenção humana.
  let nextState: PersonBiometricState = input.proposedState;
  let matchedIdentityId = person.matchedIdentityId;
  let matchScore = input.match?.score ?? person.matchScore;
  let matchThreshold = input.match?.threshold ?? policy.calibratedConfirmThreshold;

  // Regra 1: foto capturada isolada nunca vira identidade confirmada.
  if (nextState === 'CONFIRMED_IDENTITY' && (input.match?.framesEvaluated ?? 0) < policy.minConfirmFrames) {
    nextState = 'PROBABLE_MATCH';
  }

  // Resolve candidato autorizado caso haja match proposto.
  let authorizedCandidate: {
    id: string;
    fullName: string | null;
    authorizedForRecognition: boolean;
    legalBasis: LegalBasisType;
    consentExpiresAt: Date | null;
  } | null = null;

  if (input.match && (input.match.candidatePersonId || input.match.candidateTrackingGlobalId)) {
    authorizedCandidate = await prisma.personRecord.findFirst({
      where: input.match.candidatePersonId
        ? { id: input.match.candidatePersonId }
        : { trackingGlobalId: input.match.candidateTrackingGlobalId! },
      select: {
        id: true,
        fullName: true,
        authorizedForRecognition: true,
        legalBasis: true,
        consentExpiresAt: true,
      },
    });
  }

  if (nextState === 'CONFIRMED_IDENTITY' || nextState === 'PROBABLE_MATCH') {
    if (!authorizedCandidate || (policy.requireLegalBasis && !isConsentValid(authorizedCandidate))) {
      // Sem candidato autorizado/base legal válida: bloqueia identificação nominal automática.
      matchedIdentityId = null;
      matchScore = null;
      nextState =
        (input.bestQualityScore ?? person.bestQualityScore ?? 0) > 0 || input.sample?.status === 'VALIDATED'
          ? 'FACE_VALIDATED'
          : 'UNIDENTIFIED';

      await recordBiometricAudit({
        actor,
        action: 'AUTO_IDENTIFICATION_BLOCKED',
        targetPersonId: person.id,
        legalBasis: authorizedCandidate?.legalBasis ?? 'NONE',
        outcome: 'BLOCKED_NO_LEGAL_BASIS',
        metadata: {
          trackingGlobalId: input.trackingGlobalId,
          proposedState: input.proposedState,
          candidatePresent: Boolean(authorizedCandidate),
        },
      });
    } else {
      matchedIdentityId = authorizedCandidate.id;
      const canAutoConfirm =
        policy.allowAutoNominalId &&
        !input.match?.ambiguous &&
        (input.match?.framesEvaluated ?? 0) >= policy.minConfirmFrames &&
        (input.match?.score ?? 0) >= policy.calibratedConfirmThreshold &&
        (input.match?.margin ?? policy.calibratedMargin) >= policy.calibratedMargin;

      if (nextState === 'CONFIRMED_IDENTITY' && !canAutoConfirm) {
        nextState = 'PROBABLE_MATCH';
      }

      const existingPending = await prisma.identityVerification.findFirst({
        where: { personId: person.id, status: 'PENDING' },
      });
      const verData = {
        candidatePersonId: authorizedCandidate.id,
        matchScore: input.match?.score ?? null,
        calibratedThreshold: input.match?.threshold ?? policy.calibratedConfirmThreshold,
        marginScore: input.match?.margin ?? null,
        framesEvaluated: input.match?.framesEvaluated ?? 0,
        consistencyScore: input.match?.consistencyScore ?? null,
        evidence: (sanitizeForAudit(input.match?.evidence || {
          ambiguous: Boolean(input.match?.ambiguous),
          cameraId: input.cameraId ?? null,
        }) || {}) as Prisma.InputJsonValue,
      };

      if (nextState === 'CONFIRMED_IDENTITY' && canAutoConfirm) {
        await prisma.identityVerification.create({
          data: {
            personId: person.id,
            status: 'CONFIRMED',
            reviewedBy: 'policy:auto-authorized',
            reviewedAt: now,
            reviewNote: 'Confirmação multiframe automática autorizada pela política vigente.',
            ...verData,
          },
        });
      } else if (existingPending) {
        await prisma.identityVerification.update({
          where: { id: existingPending.id },
          data: verData,
        });
      } else {
        await prisma.identityVerification.create({
          data: {
            personId: person.id,
            status: 'PENDING',
            ...verData,
          },
        });
      }
    }
  }

  // Mantém confirmação humana prévia se já confirmada com consentimento válido e o novo evento for apenas captura.
  const keepConfirmed =
    person.state === 'CONFIRMED_IDENTITY' &&
    isConsentValid(person) &&
    nextState !== 'CONFIRMED_IDENTITY';

  const finalState = keepConfirmed ? 'CONFIRMED_IDENTITY' : nextState;

  const isBetterSample =
    input.bestQualityScore != null &&
    (person.bestQualityScore == null || input.bestQualityScore >= person.bestQualityScore);

  const updated = await prisma.personRecord.update({
    where: { id: person.id },
    data: {
      state: finalState,
      lastCameraId: input.cameraId ?? person.lastCameraId,
      lastSeenAt,
      entered: input.entered !== undefined ? input.entered : person.entered,
      passagesCount: input.passagesCount !== undefined ? Math.max(person.passagesCount, input.passagesCount) : person.passagesCount,
      bestSampleId: isBetterSample && createdSampleId ? createdSampleId : person.bestSampleId,
      bestSnapshotPath:
        isBetterSample && input.bestSnapshotPath
          ? input.bestSnapshotPath
          : person.bestSnapshotPath || input.sample?.imagePath || undefined,
      bestQualityScore: isBetterSample ? input.bestQualityScore : person.bestQualityScore,
      matchedIdentityId,
      matchScore,
      matchThreshold,
      duplicateGroupId:
        input.duplicateSuspectGroupId !== undefined ? input.duplicateSuspectGroupId : person.duplicateGroupId,
      isDuplicateSuspect:
        input.isDuplicateSuspect !== undefined ? input.isDuplicateSuspect : person.isDuplicateSuspect,
      retentionUntil:
        finalState === 'CONFIRMED_IDENTITY'
          ? new Date(Date.now() + policy.retentionDaysConfirmed * 86400000)
          : new Date(Date.now() + policy.retentionHoursUnidentified * 3600000),
    },
  });

  await recordBiometricAudit({
    actor,
    action: 'AI_SYNC_STATE',
    targetPersonId: updated.id,
    legalBasis: updated.legalBasis,
    outcome: finalState,
    metadata: {
      trackingGlobalId: input.trackingGlobalId,
      cameraId: input.cameraId,
      sampleId: createdSampleId,
      sampleStatus: input.sample?.status ?? null,
    },
  });

  broadcastEvent('BIOMETRIC_PERSON_UPDATED', {
    id: updated.id,
    trackingGlobalId: updated.trackingGlobalId,
    state: updated.state,
  });

  return updated;
}

export async function authorizePersonRecognition(
  actor: AuthActor,
  personIdOrTrackingId: string,
  payload: {
    legalBasis: LegalBasisType;
    processingPurpose: string;
    fullName?: string;
    notes?: string;
    consentExpiresAt?: string | null;
    authorized?: boolean;
  },
) {
  const policy = await getBiometricPolicy();
  const authorize = payload.authorized !== false;
  if (authorize && policy.requireLegalBasis && payload.legalBasis === 'NONE') {
    throw new Error('Base legal válida obrigatória antes de habilitar o reconhecimento biométrico.');
  }
  if (authorize && (!payload.processingPurpose || payload.processingPurpose.trim().length < 5)) {
    throw new Error('Finalidade explícita do tratamento biométrico é obrigatória.');
  }

  let person = await prisma.personRecord.findFirst({
    where: { OR: [{ id: personIdOrTrackingId }, { trackingGlobalId: personIdOrTrackingId }] },
  });

  if (!person) {
    // Se veio de um AccessEvent legado sem PersonRecord ainda, cria mantendo vinculação segura.
    person = await prisma.personRecord.create({
      data: {
        trackingGlobalId: personIdOrTrackingId,
        displayCode: personIdOrTrackingId,
        state: 'PERSON_DETECTED',
      },
    });
  }

  const retentionDays = policy.retentionDaysConfirmed;
  const expiresAt = payload.consentExpiresAt ? new Date(payload.consentExpiresAt) : null;

  const updated = await prisma.personRecord.update({
    where: { id: person.id },
    data: {
      authorizedForRecognition: authorize,
      legalBasis: authorize ? payload.legalBasis : 'NONE',
      processingPurpose: authorize ? payload.processingPurpose.trim() : null,
      consentRecordedAt: authorize ? new Date() : null,
      consentExpiresAt: authorize ? expiresAt : null,
      fullName: authorize ? (payload.fullName?.trim() || person.fullName) : null,
      notes: payload.notes !== undefined ? payload.notes.trim() || null : person.notes,
      retentionUntil: authorize
        ? new Date(Date.now() + retentionDays * 86400000)
        : new Date(Date.now() + policy.retentionHoursUnidentified * 3600000),
      state:
        !authorize && person.state === 'CONFIRMED_IDENTITY'
          ? (person.bestQualityScore ? 'FACE_VALIDATED' : 'UNIDENTIFIED')
          : person.state,
    },
  });

  await recordBiometricAudit({
    actor,
    action: authorize ? 'AUTHORIZE_BIOMETRIC_PROCESSING' : 'REVOKE_BIOMETRIC_PROCESSING',
    targetPersonId: updated.id,
    legalBasis: updated.legalBasis,
    outcome: 'SUCCESS',
    metadata: {
      processingPurpose: updated.processingPurpose,
      hasFullName: Boolean(updated.fullName),
      expiresAt: updated.consentExpiresAt?.toISOString() ?? null,
    },
  });

  return updated;
}

export async function verifyIdentityDecision(
  actor: AuthActor,
  personIdOrTrackingId: string,
  payload: {
    decision: 'CONFIRM' | 'REJECT' | 'KEEP_PENDING' | 'MERGE_DUPLICATE' | 'KEEP_SEPARATE';
    candidatePersonId?: string | null;
    fullName?: string;
    legalBasis?: LegalBasisType;
    processingPurpose?: string;
    reviewNote?: string;
  },
) {
  const policy = await getBiometricPolicy();
  const person = await prisma.personRecord.findFirst({
    where: { OR: [{ id: personIdOrTrackingId }, { trackingGlobalId: personIdOrTrackingId }] },
    include: { samples: true },
  });
  if (!person) {
    throw new Error('Registro de pessoa não encontrado.');
  }

  const now = new Date();
  const candidate = payload.candidatePersonId
    ? await prisma.personRecord.findFirst({
        where: { OR: [{ id: payload.candidatePersonId }, { trackingGlobalId: payload.candidatePersonId }] },
      })
    : person.matchedIdentityId
      ? await prisma.personRecord.findUnique({ where: { id: person.matchedIdentityId } })
      : null;

  if (payload.decision === 'CONFIRM') {
    const hasValidatedSample = person.samples.some((s) => s.status === 'VALIDATED') || Boolean(candidate?.bestSampleId);
    if (!hasValidatedSample && !person.bestSnapshotPath && !candidate?.bestSnapshotPath) {
      throw new Error('Não é possível confirmar identidade sem evidência facial mínima.');
    }

    const effectiveBasis =
      payload.legalBasis && payload.legalBasis !== 'NONE'
        ? payload.legalBasis
        : candidate && isConsentValid(candidate)
          ? candidate.legalBasis
          : person.legalBasis;

    const effectiveAuthorized =
      Boolean(payload.legalBasis && payload.legalBasis !== 'NONE') ||
      (candidate ? isConsentValid(candidate) : false) ||
      isConsentValid(person);

    if (policy.requireLegalBasis && (!effectiveAuthorized || effectiveBasis === 'NONE')) {
      throw new Error(
        'Base legal e autorização explícita são obrigatórias antes de confirmar uma identidade nominal.',
      );
    }

    const updated = await prisma.personRecord.update({
      where: { id: person.id },
      data: {
        state: 'CONFIRMED_IDENTITY',
        authorizedForRecognition: true,
        legalBasis: effectiveBasis,
        processingPurpose:
          payload.processingPurpose?.trim() ||
          person.processingPurpose ||
          candidate?.processingPurpose ||
          'Controle de acesso autorizado',
        consentRecordedAt: person.consentRecordedAt || now,
        matchedIdentityId: candidate?.id ?? person.matchedIdentityId,
        fullName: payload.fullName?.trim() || candidate?.fullName || person.fullName,
        isDuplicateSuspect: false,
        retentionUntil: new Date(Date.now() + policy.retentionDaysConfirmed * 86400000),
      },
    });

    await prisma.identityVerification.updateMany({
      where: { personId: person.id, status: 'PENDING' },
      data: {
        status: 'CONFIRMED',
        reviewedBy: `${actor.name} (${actor.role})`,
        reviewedAt: now,
        reviewNote: payload.reviewNote?.trim() || 'Confirmado após revisão humana.',
      },
    });

    await prisma.identityVerification.create({
      data: {
        personId: person.id,
        candidatePersonId: candidate?.id ?? null,
        status: 'CONFIRMED',
        matchScore: person.matchScore,
        calibratedThreshold: person.matchThreshold ?? policy.calibratedConfirmThreshold,
        framesEvaluated: person.samples.filter((s) => s.status === 'VALIDATED').length,
        evidence: {
          reviewedBy: actor.id,
          actorRole: actor.role,
          legalBasis: effectiveBasis,
          humanDecision: true,
        },
        reviewedBy: `${actor.name} (${actor.role})`,
        reviewedAt: now,
        reviewNote: payload.reviewNote?.trim() || 'Identidade confirmada manualmente.',
      },
    });

    await recordBiometricAudit({
      actor,
      action: 'VERIFY_IDENTITY_CONFIRM',
      targetPersonId: person.id,
      legalBasis: effectiveBasis,
      outcome: 'CONFIRMED',
      metadata: {
        candidatePersonId: candidate?.id ?? null,
        hasFullName: Boolean(updated.fullName),
      },
    });

    broadcastEvent('BIOMETRIC_VERIFICATION_UPDATED', { personId: person.id, state: updated.state });
    return updated;
  }

  if (payload.decision === 'REJECT') {
    const nextState: PersonBiometricState = person.samples.some((s) => s.status === 'VALIDATED')
      ? 'FACE_VALIDATED'
      : 'UNIDENTIFIED';

    const updated = await prisma.personRecord.update({
      where: { id: person.id },
      data: {
        state: nextState,
        matchedIdentityId: null,
        matchScore: null,
        fullName: person.authorizedForRecognition ? person.fullName : null,
      },
    });

    await prisma.identityVerification.updateMany({
      where: { personId: person.id, status: 'PENDING' },
      data: {
        status: 'REJECTED',
        reviewedBy: `${actor.name} (${actor.role})`,
        reviewedAt: now,
        reviewNote: payload.reviewNote?.trim() || 'Correspondência rejeitada na revisão.',
      },
    });

    await recordBiometricAudit({
      actor,
      action: 'VERIFY_IDENTITY_REJECT',
      targetPersonId: person.id,
      legalBasis: person.legalBasis,
      outcome: nextState,
      metadata: { previousCandidateId: candidate?.id ?? null },
    });

    broadcastEvent('BIOMETRIC_VERIFICATION_UPDATED', { personId: person.id, state: updated.state });
    return updated;
  }

  if (payload.decision === 'KEEP_PENDING') {
    const existingPending = await prisma.identityVerification.findFirst({
      where: { personId: person.id, status: 'PENDING' },
    });
    if (existingPending) {
      await prisma.identityVerification.update({
        where: { id: existingPending.id },
        data: {
          reviewedBy: `${actor.name} (${actor.role})`,
          reviewedAt: now,
          reviewNote: payload.reviewNote?.trim() || 'Mantido em análise pendente.',
        },
      });
    } else {
      await prisma.identityVerification.create({
        data: {
          personId: person.id,
          candidatePersonId: candidate?.id ?? null,
          status: 'PENDING',
          matchScore: person.matchScore,
          calibratedThreshold: person.matchThreshold ?? policy.calibratedConfirmThreshold,
          evidence: { note: payload.reviewNote?.trim() || 'Mantido pendente pelo revisor' },
          reviewedBy: `${actor.name} (${actor.role})`,
          reviewedAt: now,
          reviewNote: payload.reviewNote?.trim() || 'Mantido em análise pendente.',
        },
      });
    }

    const updated = await prisma.personRecord.update({
      where: { id: person.id },
      data: { state: 'PROBABLE_MATCH' },
    });

    await recordBiometricAudit({
      actor,
      action: 'VERIFY_IDENTITY_KEEP_PENDING',
      targetPersonId: person.id,
      legalBasis: person.legalBasis,
      outcome: 'PENDING',
    });

    return updated;
  }

  if (payload.decision === 'KEEP_SEPARATE') {
    const updated = await prisma.personRecord.update({
      where: { id: person.id },
      data: {
        isDuplicateSuspect: false,
        duplicateGroupId: null,
      },
    });
    await prisma.identityVerification.updateMany({
      where: { personId: person.id, status: 'PENDING' },
      data: {
        status: 'KEPT_SEPARATE',
        reviewedBy: `${actor.name} (${actor.role})`,
        reviewedAt: now,
        reviewNote: payload.reviewNote?.trim() || 'Registros mantidos separados por decisão humana.',
      },
    });
    await recordBiometricAudit({
      actor,
      action: 'DUPLICATE_KEEP_SEPARATE',
      targetPersonId: person.id,
      legalBasis: person.legalBasis,
      outcome: 'KEPT_SEPARATE',
    });
    return updated;
  }

  // MERGE_DUPLICATE: incorpora `person` (duplicado) dentro de `candidate` (registro principal)
  if (!candidate || candidate.id === person.id) {
    throw new Error('Selecione o registro principal de destino para unificar duplicados.');
  }

  const merged = await prisma.$transaction(async (tx) => {
    await tx.faceSample.updateMany({
      where: { personId: person.id },
      data: { personId: candidate.id },
    });

    if (person.trackingGlobalId && candidate.trackingGlobalId) {
      await tx.accessEvent.updateMany({
        where: {
          globalId: person.trackingGlobalId,
          OR: [{ eventId: null }, { event: { status: { not: 'CLOSED' } } }],
        },
        data: { globalId: candidate.trackingGlobalId },
      });
    }

    await tx.identityVerification.create({
      data: {
        personId: candidate.id,
        candidatePersonId: candidate.id,
        status: 'MERGED',
        evidence: {
          mergedFromPersonId: person.id,
          mergedFromTrackingId: person.trackingGlobalId,
        },
        reviewedBy: `${actor.name} (${actor.role})`,
        reviewedAt: now,
        reviewNote: payload.reviewNote?.trim() || `Registro ${person.displayCode} unificado com ${candidate.displayCode}.`,
      },
    });

    const bestIsSource =
      (person.bestQualityScore ?? 0) > (candidate.bestQualityScore ?? 0) && Boolean(person.bestSnapshotPath);

    const updatedCandidate = await tx.personRecord.update({
      where: { id: candidate.id },
      data: {
        passagesCount: candidate.passagesCount + person.passagesCount,
        firstSeenAt: person.firstSeenAt < candidate.firstSeenAt ? person.firstSeenAt : candidate.firstSeenAt,
        lastSeenAt: person.lastSeenAt > candidate.lastSeenAt ? person.lastSeenAt : candidate.lastSeenAt,
        bestSnapshotPath: bestIsSource ? person.bestSnapshotPath : candidate.bestSnapshotPath,
        bestQualityScore: bestIsSource ? person.bestQualityScore : candidate.bestQualityScore,
        isDuplicateSuspect: false,
      },
    });

    await tx.personRecord.delete({ where: { id: person.id } });
    return updatedCandidate;
  });

  await recordBiometricAudit({
    actor,
    action: 'DUPLICATE_MERGE',
    targetPersonId: merged.id,
    legalBasis: merged.legalBasis,
    outcome: 'MERGED',
    metadata: { mergedSourceId: person.id },
  });

  broadcastEvent('BIOMETRIC_PERSON_MERGED', { removedId: person.id, targetId: merged.id });
  return merged;
}

export async function addAuthorizedReferenceSample(
  actor: AuthActor,
  personIdOrTrackingId: string,
  filePath: string,
  fileName: string,
  meta: {
    cameraId?: string;
    qualityScore?: number;
    embedding?: number[] | null;
    embeddingModel?: string;
  },
) {
  const person = await prisma.personRecord.findFirst({
    where: { OR: [{ id: personIdOrTrackingId }, { trackingGlobalId: personIdOrTrackingId }] },
  });
  if (!person) throw new Error('Pessoa não encontrada.');

  const policy = await getBiometricPolicy();
  if (policy.requireLegalBasis && !isConsentValid(person)) {
    throw new Error('Habilite uma base legal e autorização antes de cadastrar imagem de referência biométrica.');
  }

  const protectedDir = getProtectedSnapshotsDir();
  const destName = `ref_${person.id}_${Date.now()}_${path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const destPath = path.join(protectedDir, destName);
  fs.copyFileSync(filePath, destPath);
  if (filePath !== destPath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {}
  }

  const encrypted = meta.embedding && meta.embedding.length >= 32 ? encryptEmbedding(meta.embedding) : null;
  const sample = await prisma.faceSample.create({
    data: {
      personId: person.id,
      cameraId: meta.cameraId || person.lastCameraId || 'manual-upload',
      imagePath: `${PROTECTED_SUBDIR}/${destName}`,
      status: 'VALIDATED',
      qualityScore: meta.qualityScore ?? 0.85,
      detectionScore: 0.99,
      sharpness: 85,
      resolutionW: 160,
      resolutionH: 160,
      brightness: 128,
      contrast: 48,
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      occlusionScore: 0,
      visibilityRatio: 1,
      embeddingEnc: encrypted,
      embeddingModel: encrypted ? (meta.embeddingModel || 'sface-2021dec') : null,
      embeddingDim: encrypted && meta.embedding ? meta.embedding.length : null,
      isReference: true,
    },
  });

  const apiImagePath = `/api/biometrics/samples/${sample.id}/image`;
  await prisma.faceSample.update({
    where: { id: sample.id },
    data: { imagePath: `${PROTECTED_SUBDIR}/${destName}` },
  });

  const updated = await prisma.personRecord.update({
    where: { id: person.id },
    data: {
      bestSampleId: sample.id,
      bestSnapshotPath: apiImagePath,
      bestQualityScore: Math.max(person.bestQualityScore ?? 0, sample.qualityScore),
      state: person.state === 'PERSON_DETECTED' || person.state === 'PHOTO_CAPTURED' ? 'FACE_VALIDATED' : person.state,
    },
  });

  await recordBiometricAudit({
    actor,
    action: 'ENROLL_REFERENCE_PHOTO',
    targetPersonId: person.id,
    legalBasis: person.legalBasis,
    outcome: 'SUCCESS',
    metadata: { sampleId: sample.id, hasEncryptedEmbedding: Boolean(encrypted) },
  });

  return { person: updated, sampleId: sample.id, imageUrl: apiImagePath };
}

/**
 * Retorna galeria estritamente autorizada para comparação biométrica pelo AI Service.
 * Nunca retorna amostras sem base legal ou expiradas.
 */
export async function getAuthorizedGallery(actor: AuthActor) {
  const now = new Date();
  const records = await prisma.personRecord.findMany({
    where: {
      authorizedForRecognition: true,
      legalBasis: { not: 'NONE' },
      OR: [{ consentExpiresAt: null }, { consentExpiresAt: { gt: now } }],
    },
    include: {
      samples: {
        where: {
          status: 'VALIDATED',
          embeddingEnc: { not: null },
        },
        orderBy: [{ isReference: 'desc' }, { qualityScore: 'desc' }],
        take: 5,
      },
    },
  });

  const gallery = records
    .map((r) => {
      const vectors = r.samples
        .map((s) => ({
          sampleId: s.id,
          qualityScore: s.qualityScore,
          model: s.embeddingModel || 'sface-2021dec',
          embedding: decryptEmbedding(s.embeddingEnc),
        }))
        .filter((v): v is { sampleId: string; qualityScore: number; model: string; embedding: number[] } => Boolean(v.embedding));

      if (vectors.length === 0) return null;
      return {
        personId: r.id,
        trackingGlobalId: r.trackingGlobalId,
        displayCode: r.displayCode,
        fullName: r.fullName,
        legalBasis: r.legalBasis,
        embeddings: vectors,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  await recordBiometricAudit({
    actor,
    action: 'FETCH_AUTHORIZED_GALLERY',
    outcome: 'SUCCESS',
    metadata: { count: gallery.length },
  });

  return gallery;
}

export async function getProtectedSampleFile(actor: AuthActor, sampleId: string) {
  const sample = await prisma.faceSample.findUnique({
    where: { id: sampleId },
    include: { person: { select: { id: true, legalBasis: true } } },
  });
  if (!sample || !sample.imagePath) return null;

  const baseDir = path.resolve(config.snapshotsDir);
  const candidatePath = path.resolve(baseDir, sample.imagePath.replace(/^\/?snapshots\//, ''));
  if (!candidatePath.startsWith(baseDir)) {
    throw new Error('Caminho de imagem inválido.');
  }
  if (!fs.existsSync(candidatePath)) return null;

  await recordBiometricAudit({
    actor,
    action: 'VIEW_BIOMETRIC_SAMPLE',
    targetPersonId: sample.personId,
    legalBasis: sample.person.legalBasis,
    outcome: 'SUCCESS',
    metadata: { sampleId },
  });

  return candidatePath;
}

export async function getPeopleOverview() {
  const [policy, records, events, cameras] = await Promise.all([
    getBiometricPolicy(),
    prisma.personRecord.findMany({
      include: {
        samples: {
          orderBy: [{ isReference: 'desc' }, { qualityScore: 'desc' }, { capturedAt: 'desc' }],
          take: 8,
          select: {
            id: true,
            cameraId: true,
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
          take: 5,
          include: {
            candidate: {
              select: {
                id: true,
                displayCode: true,
                fullName: true,
                bestSnapshotPath: true,
                authorizedForRecognition: true,
                legalBasis: true,
              },
            },
          },
        },
      },
      orderBy: { lastSeenAt: 'desc' },
      take: 500,
    }),
    prisma.accessEvent.findMany({
      where: { globalId: { not: null } },
      orderBy: { timestamp: 'desc' },
      include: { camera: { select: { name: true, location: true } } },
      take: 3000,
    }),
    prisma.camera.findMany({ select: { id: true, name: true } }),
  ]);

  const cameraNames = new Map(cameras.map((c) => [c.id, c.name]));

  // Agrupa passagens reais por globalId para preservar compatibilidade com histórico de acessos.
  const eventStatsByGlobalId = new Map<
    string,
    {
      globalId: string;
      firstSeen: Date;
      lastSeen: Date;
      lastCamera: string;
      lastCameraId: string;
      lastEventType: string;
      lastSnapshot: string | null;
      totalEntries: number;
      totalExits: number;
      confidence: number | null;
      trackerId: number | null;
      history: any[];
    }
  >();

  for (const ev of events) {
    if (!ev.globalId) continue;
    let bucket = eventStatsByGlobalId.get(ev.globalId);
    if (!bucket) {
      bucket = {
        globalId: ev.globalId,
        firstSeen: ev.timestamp,
        lastSeen: ev.timestamp,
        lastCamera: ev.camera?.name || ev.cameraId,
        lastCameraId: ev.cameraId,
        lastEventType: ev.eventType,
        lastSnapshot: ev.snapshotPath ?? null,
        totalEntries: 0,
        totalExits: 0,
        confidence: ev.confidence ?? null,
        trackerId: ev.trackerId ?? null,
        history: [],
      };
      eventStatsByGlobalId.set(ev.globalId, bucket);
    }
    if (ev.timestamp > bucket.lastSeen) {
      bucket.lastSeen = ev.timestamp;
      bucket.lastCamera = ev.camera?.name || ev.cameraId;
      bucket.lastCameraId = ev.cameraId;
      bucket.lastEventType = ev.eventType;
      if (ev.snapshotPath) bucket.lastSnapshot = ev.snapshotPath;
    }
    if (ev.timestamp < bucket.firstSeen) bucket.firstSeen = ev.timestamp;
    if (ev.eventType === 'ENTRY') bucket.totalEntries += 1;
    if (ev.eventType === 'EXIT') bucket.totalExits += 1;
    if (bucket.history.length < 15) {
      bucket.history.push({
        id: ev.id,
        eventType: ev.eventType,
        timestamp: ev.timestamp,
        cameraName: ev.camera?.name || ev.cameraId,
        cameraId: ev.cameraId,
        snapshotPath: ev.snapshotPath ?? null,
        confidence: ev.confidence ?? null,
      });
    }
  }

  const seenGlobalIds = new Set<string>();
  const resolveSampleUrl = (sample: { id: string; imagePath: string | null }) => {
    if (!sample.imagePath) return null;
    if (sample.imagePath.startsWith('/')) return sample.imagePath;
    if (sample.imagePath.startsWith(`${PROTECTED_SUBDIR}/`)) {
      return `/api/biometrics/samples/${sample.id}/image`;
    }
    return `/snapshots/${path.basename(sample.imagePath)}`;
  };

  const people: Array<Record<string, any>> = records.map((r) => {
    if (r.trackingGlobalId) seenGlobalIds.add(r.trackingGlobalId);
    const evStat = r.trackingGlobalId ? eventStatsByGlobalId.get(r.trackingGlobalId) : undefined;
    const totalEntries = evStat?.totalEntries ?? 0;
    const totalExits = evStat?.totalExits ?? 0;
    const passagesCount = Math.max(r.passagesCount, totalEntries + totalExits);
    const bestSample = r.samples.find((s) => s.id === r.bestSampleId) || r.samples[0] || null;
    const bestUrl =
      r.bestSnapshotPath ||
      (bestSample ? resolveSampleUrl(bestSample) : null) ||
      evStat?.lastSnapshot ||
      null;

    const latestPending = r.verifications.find((v) => v.status === 'PENDING') || null;
    const hasCapturedPhoto = Boolean(bestUrl) || r.samples.some((s) => s.status !== 'DETECTED' && Boolean(s.imagePath));
    const hasValidatedFace =
      ['FACE_VALIDATED', 'PROBABLE_MATCH', 'CONFIRMED_IDENTITY'].includes(r.state) ||
      r.samples.some((s) => s.status === 'VALIDATED');

    return {
      id: r.id,
      trackingGlobalId: r.trackingGlobalId,
      displayCode: r.displayCode,
      state: r.state,
      authorizedForRecognition: r.authorizedForRecognition,
      legalBasis: r.legalBasis,
      processingPurpose: r.processingPurpose,
      consentRecordedAt: r.consentRecordedAt,
      consentExpiresAt: r.consentExpiresAt,
      fullName: r.fullName,
      notes: r.notes,
      lastCameraId: r.lastCameraId || evStat?.lastCameraId || null,
      lastCamera:
        (r.lastCameraId ? cameraNames.get(r.lastCameraId) || r.lastCameraId : null) ||
        evStat?.lastCamera ||
        '—',
      lastSeenAt: evStat && evStat.lastSeen > r.lastSeenAt ? evStat.lastSeen : r.lastSeenAt,
      firstSeenAt: evStat && evStat.firstSeen < r.firstSeenAt ? evStat.firstSeen : r.firstSeenAt,
      entered: evStat ? evStat.lastEventType === 'ENTRY' : r.entered,
      passagesCount,
      totalEntries,
      totalExits,
      bestSnapshotPath: bestUrl,
      bestQualityScore: r.bestQualityScore ?? bestSample?.qualityScore ?? null,
      hasCapturedPhoto,
      hasValidatedFace,
      matchedIdentityId: r.matchedIdentityId,
      matchScore: r.matchScore,
      matchThreshold: r.matchThreshold ?? policy.calibratedConfirmThreshold,
      isDuplicateSuspect: r.isDuplicateSuspect,
      duplicateGroupId: r.duplicateGroupId,
      pendingVerification: latestPending,
      samples: r.samples.map((s) => ({
        ...s,
        imageUrl: resolveSampleUrl(s),
      })),
      verifications: r.verifications,
      history: evStat?.history ?? [],
    };
  });

  // Fallback de leitura para eventos legados que ainda não têm PersonRecord:
  // exibe honestamente como PHOTO_CAPTURED (se tem foto) ou PERSON_DETECTED — NUNCA como identidade confirmada.
  for (const [gid, evStat] of eventStatsByGlobalId.entries()) {
    if (seenGlobalIds.has(gid)) continue;
    const hasPhoto = Boolean(evStat.lastSnapshot);
    people.push({
      id: gid,
      trackingGlobalId: gid,
      displayCode: gid,
      state: hasPhoto ? 'PHOTO_CAPTURED' : 'PERSON_DETECTED',
      authorizedForRecognition: false,
      legalBasis: 'NONE',
      processingPurpose: null,
      consentRecordedAt: null,
      consentExpiresAt: null,
      fullName: null,
      notes: null,
      lastCameraId: evStat.lastCameraId,
      lastCamera: evStat.lastCamera,
      lastSeenAt: evStat.lastSeen,
      firstSeenAt: evStat.firstSeen,
      entered: evStat.lastEventType === 'ENTRY',
      passagesCount: evStat.totalEntries + evStat.totalExits,
      totalEntries: evStat.totalEntries,
      totalExits: evStat.totalExits,
      bestSnapshotPath: evStat.lastSnapshot,
      bestQualityScore: null,
      hasCapturedPhoto: hasPhoto,
      hasValidatedFace: false,
      matchedIdentityId: null,
      matchScore: null,
      matchThreshold: policy.calibratedConfirmThreshold,
      isDuplicateSuspect: false,
      duplicateGroupId: null,
      pendingVerification: null,
      samples: [],
      verifications: [],
      history: evStat.history,
    });
  }

  const metrics = {
    trackedPeople: people.length,
    photosCaptured: people.filter((p) => p.hasCapturedPhoto).length,
    facesQualityValidated: people.filter((p) => p.hasValidatedFace).length,
    pendingVerifications: people.filter((p) => p.state === 'PROBABLE_MATCH' || Boolean(p.pendingVerification)).length,
    confirmedIdentities: people.filter((p) => p.state === 'CONFIRMED_IDENTITY').length,
    currentlyDetectedInVenue: people.filter((p) => p.entered).length,
    duplicateSuspects: people.filter((p) => p.isDuplicateSuspect).length,
  };

  return { policy, metrics, people };
}

export async function runBiometricRetentionCleanup(actor?: AuthActor | null) {
  const policy = await getBiometricPolicy();
  const activeEvent = await getActiveEvent();
  const now = new Date();
  const unidentifiedCutoff = new Date(Date.now() - policy.retentionHoursUnidentified * 3600000);
  const confirmedCutoff = new Date(Date.now() - policy.retentionDaysConfirmed * 86400000);

  let removedUnidentified = 0;
  let anonymizedExpiredConsents = 0;

  // Nunca apaga dados de uma sessão durante evento monitorado ativo.
  if (!activeEvent) {
    const expiredUnidentified = await prisma.personRecord.findMany({
      where: {
        authorizedForRecognition: false,
        state: { not: 'CONFIRMED_IDENTITY' },
        OR: [{ retentionUntil: { lt: now } }, { lastSeenAt: { lt: unidentifiedCutoff } }],
      },
      include: { samples: { select: { id: true, imagePath: true } } },
    });

    for (const rec of expiredUnidentified) {
      for (const s of rec.samples) {
        if (s.imagePath && s.imagePath.startsWith(`${PROTECTED_SUBDIR}/`)) {
          const fullPath = path.resolve(config.snapshotsDir, s.imagePath);
          if (fullPath.startsWith(path.resolve(config.snapshotsDir)) && fs.existsSync(fullPath)) {
            try {
              fs.unlinkSync(fullPath);
            } catch {}
          }
        }
      }
      if (rec.trackingGlobalId) {
        await prisma.accessEvent.updateMany({
          where: {
            globalId: rec.trackingGlobalId,
            OR: [{ eventId: null }, { event: { status: 'CLOSED' } }],
          },
          data: { globalId: null, snapshotPath: null },
        });
      }
      await prisma.personRecord.delete({ where: { id: rec.id } });
      removedUnidentified += 1;
    }

    // Remove vetores/amostras de autorizados cujo consentimento expirou ou passou do prazo máximo,
    // preservando todas as contagens anônimas em `access_events`.
    const expiredAuthorized = await prisma.personRecord.findMany({
      where: {
        authorizedForRecognition: true,
        OR: [
          { consentExpiresAt: { lt: now } },
          { retentionUntil: { lt: now } },
          { lastSeenAt: { lt: confirmedCutoff } },
        ],
      },
      include: { samples: { select: { id: true, imagePath: true } } },
    });

    for (const rec of expiredAuthorized) {
      for (const s of rec.samples) {
        if (s.imagePath && s.imagePath.startsWith(`${PROTECTED_SUBDIR}/`)) {
          const fullPath = path.resolve(config.snapshotsDir, s.imagePath);
          if (fullPath.startsWith(path.resolve(config.snapshotsDir)) && fs.existsSync(fullPath)) {
            try {
              fs.unlinkSync(fullPath);
            } catch {}
          }
        }
      }
      await prisma.faceSample.deleteMany({ where: { personId: rec.id } });
      await prisma.personRecord.update({
        where: { id: rec.id },
        data: {
          authorizedForRecognition: false,
          legalBasis: 'NONE',
          fullName: null,
          bestSampleId: null,
          bestSnapshotPath: null,
          state: 'UNIDENTIFIED',
        },
      });
      anonymizedExpiredConsents += 1;
    }
  }

  await recordBiometricAudit({
    actor: actor ?? { id: 'retention-scheduler', email: 'system@local', name: 'Política de Retenção', role: 'ADMIN', via: 'compatible' },
    action: 'BIOMETRIC_RETENTION_CLEANUP',
    outcome: activeEvent ? 'SKIPPED_ACTIVE_EVENT' : 'SUCCESS',
    metadata: { removedUnidentified, anonymizedExpiredConsents, activeEventId: activeEvent?.id ?? null },
  });

  return { removedUnidentified, anonymizedExpiredConsents, skippedDueToActiveEvent: Boolean(activeEvent) };
}
