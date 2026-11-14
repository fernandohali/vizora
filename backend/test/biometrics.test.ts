import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { config } from '../src/config/index.js';
import { decryptEmbedding, encryptEmbedding, sanitizeForAudit } from '../src/services/biometricCrypto.js';
import { api, prisma, resetDatabase, startServer, uid } from './helpers.js';

let srv: { base: string; close: () => Promise<void> };
const createdFiles: string[] = [];

before(async () => {
  process.env.UEFLUX_BIOMETRIC_KEY = 'unit-test-biometric-key-32bytes!!';
  process.env.UEFLUX_SESSION_SECRET = 'unit-test-session-secret-32bytes!';
  process.env.UEFLUX_AI_SERVICE_TOKEN = 'unit-test-ai-token-secret';
  srv = await startServer();
});

after(async () => {
  for (const f of createdFiles) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {}
  }
  await srv.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  delete process.env.UEFLUX_BIOMETRIC_STRICT;
  await resetDatabase();
});

describe('Biometria, estados faciais, LGPD e RBAC', () => {
  it('criptografa vetores faciais com AES-256-GCM e sanitiza logs de auditoria', () => {
    const raw = Array.from({ length: 128 }, (_, i) => Number(((i - 64) / 100).toFixed(4)));
    const encrypted = encryptEmbedding(raw);
    assert.ok(encrypted.startsWith('enc:v1:'));
    assert.ok(!encrypted.includes('0.63'));
    const decoded = decryptEmbedding(encrypted);
    assert.ok(decoded);
    assert.equal(decoded.length, 128);
    assert.ok(Math.abs(decoded[0] - raw[0]) < 1e-4);

    const sanitized = sanitizeForAudit({
      cameraId: 'cam-a',
      embedding: raw,
      embeddingEnc: encrypted,
      passwordHash: 'secret-hash',
    });
    assert.equal(sanitized?.embedding, '[REDACTED]');
    assert.equal(sanitized?.embeddingEnc, '[REDACTED]');
    assert.equal(sanitized?.passwordHash, '[REDACTED]');
    assert.equal(sanitized?.cameraId, 'cam-a');
  });

  it('nunca promove captura única ou visitante sem base legal a identidade confirmada', async () => {
    const fakeVec = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));

    // 1. Captura única não validada
    const r1 = await api(srv.base, 'POST', '/api/biometrics/ai-sync', {
      trackingGlobalId: 'P-AABBCC-0001',
      proposedState: 'PHOTO_CAPTURED',
      cameraId: 'cam-a',
      entered: true,
      passagesCount: 1,
      bestQualityScore: 0.41,
      sample: {
        cameraId: 'cam-a',
        status: 'CAPTURED',
        qualityScore: 0.41,
        detectionScore: 0.72,
        sharpness: 14,
        resolutionW: 48,
        resolutionH: 52,
        brightness: 110,
        contrast: 30,
        headYaw: 25,
        headPitch: 5,
        headRoll: 4,
        occlusionScore: 0.1,
        visibilityRatio: 0.9,
        rejectionReasons: ['blurry_face', 'excessive_yaw'],
      },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.person.state, 'PHOTO_CAPTURED');

    // 2. Tentativa indevida de marcar visitante sem autorização como CONFIRMED_IDENTITY
    const r2 = await api(srv.base, 'POST', '/api/biometrics/ai-sync', {
      trackingGlobalId: 'P-AABBCC-0001',
      proposedState: 'CONFIRMED_IDENTITY',
      cameraId: 'cam-a',
      bestQualityScore: 0.88,
      sample: {
        cameraId: 'cam-a',
        status: 'VALIDATED',
        qualityScore: 0.88,
        detectionScore: 0.96,
        sharpness: 92,
        resolutionW: 128,
        resolutionH: 136,
        brightness: 128,
        contrast: 52,
        headYaw: 3,
        headPitch: 2,
        headRoll: 1,
        occlusionScore: 0.02,
        visibilityRatio: 0.98,
        embedding: fakeVec,
      },
      match: {
        candidatePersonId: null,
        score: 0.91,
        framesEvaluated: 4,
      },
    });
    assert.equal(r2.status, 200);
    assert.notEqual(r2.body.person.state, 'CONFIRMED_IDENTITY');
    assert.equal(r2.body.person.state, 'FACE_VALIDATED');

    // Verifica que o vetor foi criptografado no banco e nunca exposto no endpoint público de pessoas
    const storedSample = await prisma.faceSample.findFirst({ where: { status: 'VALIDATED' } });
    assert.ok(storedSample?.embeddingEnc?.startsWith('enc:v1:'));

    const overview = await api(srv.base, 'GET', '/api/biometrics/people');
    assert.equal(overview.status, 200);
    const jsonText = JSON.stringify(overview.body);
    assert.ok(!jsonText.includes('enc:v1:'));
    assert.ok(!jsonText.includes('embeddingEnc'));
    assert.equal(overview.body.metrics.trackedPeople, 1);
    assert.equal(overview.body.metrics.confirmedIdentities, 0);
    assert.equal(overview.body.metrics.facesQualityValidated, 1);
  });

  it('mantém correspondência forte como pendente até revisão humana quando auto-confirmação está desligada', async () => {
    const authVec = Array.from({ length: 128 }, (_, i) => (i === 5 ? 0.9 : 0.01));

    // Cria pessoa cadastrada e autorizada com foto de referência protegida
    await api(srv.base, 'POST', '/api/biometrics/ai-sync', {
      trackingGlobalId: 'P-REF001-0001',
      proposedState: 'FACE_VALIDATED',
      cameraId: 'cam-a',
      bestQualityScore: 0.9,
      sample: {
        cameraId: 'cam-a',
        status: 'VALIDATED',
        qualityScore: 0.9,
        detectionScore: 0.98,
        sharpness: 110,
        resolutionW: 160,
        resolutionH: 170,
        brightness: 125,
        contrast: 50,
        headYaw: 2,
        headPitch: 1,
        headRoll: 0,
        occlusionScore: 0,
        visibilityRatio: 1,
        embedding: authVec,
      },
    });

    const authResp = await api(srv.base, 'POST', '/api/biometrics/people/P-REF001-0001/authorize', {
      legalBasis: 'CONSENT',
      processingPurpose: 'Credenciamento autorizado do participante no evento',
      fullName: 'Maria Pesquisadora',
    });
    assert.equal(authResp.status, 200);
    const refId = authResp.body.person.id as string;

    // Upload de foto de referência protegida (JPEG válido mínimo)
    const jpgPath = path.join(config.snapshotsDir, `test_ref_${Date.now()}.jpg`);
    fs.mkdirSync(path.dirname(jpgPath), { recursive: true });
    fs.writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    createdFiles.push(jpgPath);

    const form = new FormData();
    form.append('photo', new Blob([fs.readFileSync(jpgPath)], { type: 'image/jpeg' }), 'ref.jpg');
    const enrollRes = await fetch(`${srv.base}/api/biometrics/people/${refId}/enroll-photo`, {
      method: 'POST',
      body: form,
    });
    const enrollJson: any = await enrollRes.json();
    assert.equal(enrollRes.status, 200);
    assert.ok(String(enrollJson.imageUrl).startsWith('/api/biometrics/samples/'));

    // Verifica que acesso direto à subpasta protegida é negado
    const directRes = await fetch(`${srv.base}/snapshots/biometric_protected/ref_${refId}_any.jpg`);
    assert.equal(directRes.status, 403);

    // Galeria autorizada retornada para o AI Service contém somente registros autorizados
    const galleryRes = await api(
      srv.base,
      'GET',
      '/api/biometrics/gallery',
      undefined,
      { 'X-AI-Service-Token': process.env.UEFLUX_AI_SERVICE_TOKEN! },
    );
    assert.equal(galleryRes.status, 200);
    assert.equal(galleryRes.body.gallery.length, 1);
    assert.equal(galleryRes.body.gallery[0].personId, refId);

    // Visitante observado em outra câmera com match multiframe fica como PROBABLE_MATCH (pendente)
    const syncCandidate = await api(srv.base, 'POST', '/api/biometrics/ai-sync', {
      trackingGlobalId: 'P-NEW002-0001',
      proposedState: 'CONFIRMED_IDENTITY',
      cameraId: 'cam-b',
      entered: true,
      passagesCount: 1,
      bestQualityScore: 0.85,
      match: {
        candidatePersonId: refId,
        score: 0.61,
        threshold: 0.42,
        margin: 0.19,
        framesEvaluated: 4,
        consistencyScore: 0.92,
      },
    });
    assert.equal(syncCandidate.status, 200);
    assert.equal(syncCandidate.body.person.state, 'PROBABLE_MATCH');

    // Revisor humano confirma a correspondência
    const confirmResp = await api(srv.base, 'POST', '/api/biometrics/people/P-NEW002-0001/verify', {
      decision: 'CONFIRM',
      candidatePersonId: refId,
      reviewNote: 'Evidências consistentes entre Portão A e Portão B',
    });
    assert.equal(confirmResp.status, 200);
    assert.equal(confirmResp.body.person.state, 'CONFIRMED_IDENTITY');
    assert.equal(confirmResp.body.person.fullName, 'Maria Pesquisadora');

    // Confere auditoria registrada sem expor vetores
    const auditResp = await api(srv.base, 'GET', '/api/biometrics/audit');
    assert.equal(auditResp.status, 200);
    assert.ok(auditResp.body.logs.some((l: any) => l.action === 'VERIFY_IDENTITY_CONFIRM'));
  });

  it('aplica RBAC estrito (ADMIN, OPERATOR, VIEWER) e protege imagens biométricas', async () => {
    // Bootstrap inicial: cria ADMIN
    const adminCreate = await api(srv.base, 'POST', '/api/auth/users', {
      email: 'admin@uesb.br',
      name: 'Administrador LGPD',
      password: 'AdminPassword123!',
      role: 'ADMIN',
    });
    assert.equal(adminCreate.status, 201);

    // Em modo estrito (já existe usuário no banco), anônimo recebe 401
    const unauthPeople = await api(srv.base, 'GET', '/api/biometrics/people');
    assert.equal(unauthPeople.status, 401);

    const adminLogin = await api(srv.base, 'POST', '/api/auth/login', {
      email: 'admin@uesb.br',
      password: 'AdminPassword123!',
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token as string;

    // Cria OPERATOR e VIEWER
    const opCreate = await api(
      srv.base,
      'POST',
      '/api/auth/users',
      { email: 'op@uesb.br', name: 'Operador Portaria', password: 'OperatorPassword1!', role: 'OPERATOR' },
      { Authorization: `Bearer ${adminToken}` },
    );
    assert.equal(opCreate.status, 201);

    const viewCreate = await api(
      srv.base,
      'POST',
      '/api/auth/users',
      { email: 'viewer@uesb.br', name: 'Auditor Somente Leitura', password: 'ViewerPassword123!', role: 'VIEWER' },
      { Authorization: `Bearer ${adminToken}` },
    );
    assert.equal(viewCreate.status, 201);

    const opLogin = await api(srv.base, 'POST', '/api/auth/login', { email: 'op@uesb.br', password: 'OperatorPassword1!' });
    const viewerLogin = await api(srv.base, 'POST', '/api/auth/login', { email: 'viewer@uesb.br', password: 'ViewerPassword123!' });
    const opToken = opLogin.body.token as string;
    const viewerToken = viewerLogin.body.token as string;

    // VIEWER pode consultar pessoas, mas não pode ler auditoria nem aprovar/alterar política
    const viewerPeople = await api(srv.base, 'GET', '/api/biometrics/people', undefined, {
      Authorization: `Bearer ${viewerToken}`,
    });
    assert.equal(viewerPeople.status, 200);

    const viewerAudit = await api(srv.base, 'GET', '/api/biometrics/audit', undefined, {
      Authorization: `Bearer ${viewerToken}`,
    });
    assert.equal(viewerAudit.status, 403);

    // OPERATOR não pode alterar política biométrica nem disparar expurgo administrativo
    const opPolicyPut = await api(
      srv.base,
      'PUT',
      '/api/biometrics/policy',
      { allowAutoNominalId: true },
      { Authorization: `Bearer ${opToken}` },
    );
    assert.equal(opPolicyPut.status, 403);

    // ADMIN pode atualizar política
    const adminPolicyPut = await api(
      srv.base,
      'PUT',
      '/api/biometrics/policy',
      { calibratedConfirmThreshold: 0.45 },
      { Authorization: `Bearer ${adminToken}` },
    );
    assert.equal(adminPolicyPut.status, 200);
    assert.equal(adminPolicyPut.body.policy.calibratedConfirmThreshold, 0.45);
  });

  it('unifica registros duplicados e executa retenção preservando contagens anônimas', async () => {
    const ev1 = await api(srv.base, 'POST', '/api/events', {
      passageUid: uid('pass'),
      cameraId: 'cam-a',
      globalId: 'P-DA0001-0001',
      eventType: 'ENTRY',
    });
    assert.equal(ev1.status, 201);
    const ev2 = await api(srv.base, 'POST', '/api/events', {
      passageUid: uid('pass'),
      cameraId: 'cam-b',
      globalId: 'P-DA0002-0001',
      eventType: 'ENTRY',
    });
    assert.equal(ev2.status, 201);

    await api(srv.base, 'POST', '/api/biometrics/ai-sync', {
      trackingGlobalId: 'P-DA0001-0001',
      proposedState: 'FACE_VALIDATED',
      cameraId: 'cam-a',
      bestQualityScore: 0.82,
      passagesCount: 1,
    });
    await api(srv.base, 'POST', '/api/biometrics/ai-sync', {
      trackingGlobalId: 'P-DA0002-0001',
      proposedState: 'PROBABLE_MATCH',
      cameraId: 'cam-b',
      bestQualityScore: 0.74,
      passagesCount: 1,
      isDuplicateSuspect: true,
      duplicateSuspectGroupId: 'dup-grp-1',
    });

    const target = await prisma.personRecord.findUniqueOrThrow({ where: { trackingGlobalId: 'P-DA0001-0001' } });
    const mergeResp = await api(srv.base, 'POST', '/api/biometrics/people/P-DA0002-0001/verify', {
      decision: 'MERGE_DUPLICATE',
      candidatePersonId: target.id,
      reviewNote: 'Mesma pessoa rastreada entre Portão A e B',
    });
    assert.equal(mergeResp.status, 200);
    assert.equal(mergeResp.body.person.isDuplicateSuspect, false);

    // Simula expiração de retenção no registro não autorizado
    await prisma.personRecord.update({
      where: { id: target.id },
      data: {
        retentionUntil: new Date(Date.now() - 3600_000),
        lastSeenAt: new Date(Date.now() - 48 * 3600_000),
      },
    });

    const retentionRes = await api(srv.base, 'POST', '/api/biometrics/retention/run');
    assert.equal(retentionRes.status, 200);
    assert.equal(retentionRes.body.removedUnidentified, 1);

    // Garante que as passagens anônimas continuam intactas para contagem de fluxo
    const remainingAccessEvents = await prisma.accessEvent.findMany();
    assert.equal(remainingAccessEvents.length, 2);
    assert.equal(remainingAccessEvents[0].globalId, null);
    assert.equal(remainingAccessEvents[1].globalId, null);
  });
});
