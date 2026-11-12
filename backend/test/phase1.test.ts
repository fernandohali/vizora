// Fase 1 — integridade da contagem e histórico por evento. DADOS SIMULADOS:
// passagens e estados de câmera abaixo são enviados pelo teste, imitando a IA.
//
// Execução (banco de teste, nunca o de produção):
//   DATABASE_URL=postgresql://.../ueflux_test AI_NOTIFY_DISABLED=1 npm test
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { api, CONFIRM_LINE, ENTRY_LINE, prisma, resetDatabase, startServer, uid } from './helpers.js';
import { startOfLocalDay, localDateKey } from '../src/services/timezone.js';

let base = '';
let close: () => Promise<void>;

before(async () => {
  ({ base, close } = await startServer());
});
after(async () => {
  await close();
  await prisma.$disconnect();
});
beforeEach(resetDatabase);

const iso = (offsetSeconds = 0) => new Date(Date.now() + offsetSeconds * 1000).toISOString();

async function createEvent(name = 'FENTEC dia 1', extra: Record<string, unknown> = {}) {
  const res = await api(base, 'POST', '/api/monitored-events', {
    name,
    location: 'UESB',
    startsAt: iso(-3600),
    endsAt: iso(8 * 3600),
    ...extra,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function startEvent(id: string) {
  const res = await api(base, 'POST', `/api/monitored-events/${id}/start`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function passage(eventType: 'ENTRY' | 'EXIT', extra: Record<string, unknown> = {}) {
  return api(base, 'POST', '/api/events', { passageUid: uid(), cameraId: 'cam-a', eventType, trackerId: 1, ...extra });
}

describe('integridade das passagens', () => {
  it('o mesmo passageUid enviado duas vezes gera um único registro', async () => {
    const passageUid = uid();
    const first = await api(base, 'POST', '/api/events', { passageUid, cameraId: 'cam-a', eventType: 'ENTRY' });
    const second = await api(base, 'POST', '/api/events', { passageUid, cameraId: 'cam-a', eventType: 'ENTRY' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.event.id, first.body.event.id);
    assert.equal(await prisma.accessEvent.count(), 1);
  });

  it('envios simultâneos do mesmo passageUid não duplicam', async () => {
    const passageUid = uid();
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      api(base, 'POST', '/api/events', { passageUid, cameraId: 'cam-a', eventType: 'EXIT' })));
    assert.ok(results.every((r) => r.status === 200 || r.status === 201));
    assert.equal(await prisma.accessEvent.count(), 1);
  });

  it('lote após reconexão: novos gravados, repetidos ignorados, câmera inválida rejeitada', async () => {
    const repeated = uid();
    await api(base, 'POST', '/api/events', { passageUid: repeated, cameraId: 'cam-a', eventType: 'ENTRY' });
    const fresh = uid();
    const bad = uid();
    const res = await api(base, 'POST', '/api/events/batch', {
      passages: [
        { passageUid: repeated, cameraId: 'cam-a', eventType: 'ENTRY' },
        { passageUid: fresh, cameraId: 'cam-b', eventType: 'EXIT' },
        { passageUid: bad, cameraId: 'cam-inexistente', eventType: 'ENTRY' },
      ],
    });
    assert.equal(res.status, 200);
    const byUid = Object.fromEntries(res.body.results.map((r: any) => [r.passageUid, r.status]));
    assert.deepEqual(byUid, { [repeated]: 'duplicate', [fresh]: 'created', [bad]: 'rejected' });
    assert.equal(await prisma.accessEvent.count(), 2);
  });

  it('lote sem passageUid é recusado (sem idempotência não há reenvio seguro)', async () => {
    const res = await api(base, 'POST', '/api/events/batch', { passages: [{ cameraId: 'cam-a', eventType: 'ENTRY' }] });
    assert.equal(res.status, 400);
  });

  it('foto de pessoa sem passagens não cria uma entrada falsa', async () => {
    const before = await prisma.accessEvent.count();
    // Sem arquivo: a rota recusa; o ponto é que nenhuma passagem é criada.
    await api(base, 'POST', '/api/events/people/P-ABCDEF-0001/photo');
    assert.equal(await prisma.accessEvent.count(), before);
  });
});

describe('ciclo de vida do evento', () => {
  it('passagens são vinculadas ao evento em andamento', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    await passage('ENTRY');
    await passage('ENTRY');
    await passage('EXIT');
    const rows = await prisma.accessEvent.findMany();
    assert.ok(rows.every((r) => r.eventId === event.id));
  });

  it('só um evento pode estar em andamento', async () => {
    const a = await createEvent('A');
    const b = await createEvent('B');
    await startEvent(a.id);
    const res = await api(base, 'POST', `/api/monitored-events/${b.id}/start`);
    assert.equal(res.status, 409);
    assert.equal(res.body.activeEventId, a.id);
  });

  // Cenários 11 e 12
  it('evento encerrado preserva os dados e um novo evento começa do zero', async () => {
    const first = await createEvent('Dia 1', { initialOccupancy: 5 });
    await startEvent(first.id);
    await passage('ENTRY');
    await passage('ENTRY');
    await passage('EXIT');
    const closed = await api(base, 'POST', `/api/monitored-events/${first.id}/close`);
    assert.equal(closed.status, 200);
    assert.equal(closed.body.status, 'CLOSED');
    assert.equal(closed.body.summary.totals.entries, 2);
    assert.equal(closed.body.summary.totals.estimatedOccupancy, 6); // 5 + 2 - 1

    const second = await createEvent('Dia 2');
    await startEvent(second.id);
    await passage('ENTRY');

    const stats = await api(base, 'GET', '/api/stats/realtime');
    assert.equal(stats.body.scope, 'event');
    assert.equal(stats.body.event.id, second.id);
    assert.equal(stats.body.totalEntries, 1);
    assert.equal(stats.body.totalExits, 0);

    const old = await api(base, 'GET', `/api/monitored-events/${first.id}/summary`);
    assert.equal(old.body.summary.totals.entries, 2);
    assert.equal(old.body.summary.totals.exits, 1);
    assert.equal(old.body.event.status, 'CLOSED');
  });

  it('evento encerrado não pode ser alterado nem reiniciado', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    await api(base, 'POST', `/api/monitored-events/${event.id}/close`);
    assert.equal((await api(base, 'PATCH', `/api/monitored-events/${event.id}`, { name: 'x' })).status, 409);
    assert.equal((await api(base, 'POST', `/api/monitored-events/${event.id}/start`)).status, 409);
  });

  it('passagem entregue com atraso cai no evento em que aconteceu, mesmo já encerrado', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    const crossedAt = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    await api(base, 'POST', `/api/monitored-events/${event.id}/close`);
    const late = await api(base, 'POST', '/api/events', { passageUid: uid(), cameraId: 'cam-a', eventType: 'ENTRY', timestamp: crossedAt });
    assert.equal(late.status, 201);
    assert.equal(late.body.event.eventId, event.id);
  });

  it('limpar dados de teste não apaga passagens de eventos', async () => {
    await passage('ENTRY'); // fora de evento
    const event = await createEvent();
    await startEvent(event.id);
    await passage('ENTRY');
    const res = await api(base, 'POST', '/api/events/clear-test-data');
    assert.equal(res.body.deletedCount, 1);
    assert.equal(await prisma.accessEvent.count({ where: { eventId: event.id } }), 1);
  });

  it('excluir pessoa não apaga passagens de evento encerrado', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    await passage('ENTRY', { globalId: 'P-ABCDEF-0007' });
    await api(base, 'POST', `/api/monitored-events/${event.id}/close`);
    await api(base, 'DELETE', '/api/events/people/P-ABCDEF-0007');
    assert.equal(await prisma.accessEvent.count({ where: { eventId: event.id } }), 1);
  });
});

describe('ocupação estimada', () => {
  it('usa ocupação inicial, entradas, saídas e ajustes, e se declara estimativa', async () => {
    const event = await createEvent('Feira', { initialOccupancy: 10 });
    await startEvent(event.id);
    await api(base, 'PUT', '/api/counting-lines/cam-a', { entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE, mode: 'BIDIRECTIONAL' });
    for (let i = 0; i < 4; i += 1) await passage('ENTRY');
    await passage('EXIT');
    const adj = await api(base, 'POST', `/api/monitored-events/${event.id}/adjustments`, { delta: -2, reason: 'Contagem manual na saída de emergência', operator: 'op1' });
    assert.equal(adj.status, 201);
    const stats = await api(base, 'GET', '/api/stats/realtime');
    assert.equal(stats.body.estimatedOccupancy, 11); // 10 + 4 - 1 - 2
    assert.equal(stats.body.occupancy.kind, 'estimate');
    assert.equal(stats.body.adjustments, -2);
    assert.equal(stats.body.coverage.exitCoverage, true);
  });

  it('sem portal que conte saídas, avisa que a ocupação tende a ficar superestimada', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    await api(base, 'PUT', '/api/counting-lines/cam-a', { entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE, mode: 'ENTRY_ONLY' });
    const stats = await api(base, 'GET', '/api/stats/realtime');
    assert.equal(stats.body.coverage.exitCoverage, false);
    assert.equal(stats.body.occupancy.reliable, false);
    assert.ok(stats.body.coverage.warnings.some((w: string) => w.includes('saídas')));
  });

  it('amostras de ocupação são idempotentes por minuto', async () => {
    const event = await createEvent();
    await startEvent(event.id); // já grava uma amostra
    await passage('ENTRY');
    await api(base, 'POST', `/api/monitored-events/${event.id}/adjustments`, { delta: 1, reason: 'ajuste de teste' });
    const samples = await prisma.occupancySample.findMany({ where: { eventId: event.id } });
    const minutes = new Set(samples.map((s) => s.at.toISOString()));
    assert.equal(samples.length, minutes.size);
  });
});

// Cenário 9
describe('câmera offline', () => {
  it('preserva registros anteriores, registra a perda de sinal e sinaliza falta de cobertura', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    await api(base, 'PUT', '/api/counting-lines/cam-a', { entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE, portalName: 'Portão A' });
    await passage('ENTRY');
    await api(base, 'POST', '/api/cameras/cam-a/status', { status: 'processing' });
    const down = await api(base, 'POST', '/api/cameras/cam-a/status', { status: 'reconnecting', error: 'Câmera fora da rede' });
    assert.equal(down.body.status, 'WARNING');
    // Repetir o mesmo estado não cria novo registro.
    const again = await api(base, 'POST', '/api/cameras/cam-a/status', { status: 'reconnecting', error: 'Câmera fora da rede' });
    assert.equal(again.body.logged, false);

    const stats = await api(base, 'GET', '/api/stats/realtime');
    assert.equal(stats.body.totalEntries, 1);
    assert.equal(stats.body.coverage.offlinePortals.length, 1);
    assert.equal(stats.body.occupancy.reliable, false);

    await api(base, 'POST', '/api/cameras/cam-a/status', { status: 'processing' });
    await api(base, 'POST', `/api/monitored-events/${event.id}/close`);
    const summary = await api(base, 'GET', `/api/monitored-events/${event.id}/summary`);
    assert.equal(summary.body.summary.cameraDowntime.length, 1);
    assert.equal(summary.body.summary.cameraDowntime[0].cameraId, 'cam-a');
    assert.ok(summary.body.summary.cameraDowntime[0].to);
  });
});

describe('linhas de contagem configuráveis e persistentes', () => {
  it('cria a linha padrão e a recupera depois de "reiniciar" (nova conexão ao banco)', async () => {
    const saved = await api(base, 'PUT', '/api/counting-lines/cam-a', {
      entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE, mode: 'ENTRY_ONLY', invertDirection: true, portalName: 'Portão A',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    // Cenário 10: outro cliente (como um processo novo) lê a mesma configuração.
    const fresh = new PrismaClient();
    try {
      const line = await fresh.countingLine.findFirstOrThrow({ where: { cameraId: 'cam-a' } });
      assert.equal(line.mode, 'ENTRY_ONLY');
      assert.equal(line.invertDirection, true);
      assert.deepEqual(line.entryLine, ENTRY_LINE);
    } finally {
      await fresh.$disconnect();
    }
    const ai = await api(base, 'GET', '/api/counting-lines/resolve/cam-a?format=ai');
    assert.equal(ai.body.mode, 'ENTRY_ONLY');
    assert.equal(ai.body.invert_direction, true);
  });

  it('linha do evento sobrepõe a padrão e herda a geometria', async () => {
    await api(base, 'PUT', '/api/counting-lines/cam-a', { entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE });
    const event = await createEvent();
    await startEvent(event.id);
    const specific = await api(base, 'PUT', '/api/counting-lines/cam-a', { eventId: event.id, enabled: false });
    assert.equal(specific.status, 200);
    assert.deepEqual(specific.body.entryLine, ENTRY_LINE);
    const resolved = await api(base, 'GET', '/api/counting-lines/resolve/cam-a');
    assert.equal(resolved.body.eventId, event.id);
    assert.equal(resolved.body.enabled, false);
  });

  it('recusa geometria inválida', async () => {
    const res = await api(base, 'PUT', '/api/counting-lines/cam-a', {
      entryLine: ENTRY_LINE, confirmationLine: [[0.54, 0.70], [0.43, 0.70]],
    });
    assert.equal(res.status, 400);
  });

  it('excluir uma linha que já gerou passagens só a desativa', async () => {
    const line = await api(base, 'PUT', '/api/counting-lines/cam-a', { entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE });
    await passage('ENTRY', { countingLineId: line.body.id });
    const res = await api(base, 'DELETE', '/api/counting-lines/cam-a');
    assert.equal(res.body.disabled, true);
    const kept = await prisma.accessEvent.findFirstOrThrow();
    assert.equal(kept.countingLineId, line.body.id);
  });

  it('configuração de evento encerrado fica congelada', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    await api(base, 'PUT', '/api/counting-lines/cam-a', { eventId: event.id, entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE });
    await api(base, 'POST', `/api/monitored-events/${event.id}/close`);
    const res = await api(base, 'PUT', '/api/counting-lines/cam-a', { eventId: event.id, enabled: false });
    assert.equal(res.status, 409);
  });

  it('o resumo separa as passagens por portal', async () => {
    const event = await createEvent();
    await startEvent(event.id);
    const a = await api(base, 'PUT', '/api/counting-lines/cam-a', { entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE, portalName: 'Portão A' });
    const b = await api(base, 'PUT', '/api/counting-lines/cam-b', { entryLine: ENTRY_LINE, confirmationLine: CONFIRM_LINE, portalName: 'Portão B' });
    await passage('ENTRY', { countingLineId: a.body.id });
    await passage('ENTRY', { countingLineId: a.body.id });
    await api(base, 'POST', '/api/events', { passageUid: uid(), cameraId: 'cam-b', eventType: 'EXIT', countingLineId: b.body.id });
    const summary = await api(base, 'GET', `/api/monitored-events/${event.id}/summary`);
    const portals = Object.fromEntries(summary.body.summary.portals.map((p: any) => [p.portalName, p]));
    assert.equal(portals['Portão A'].entries, 2);
    assert.equal(portals['Portão B'].exits, 1);
    assert.equal(summary.body.summary.hourly.reduce((n: number, h: any) => n + h.entries + h.exits, 0), 3);
  });
});

describe('fuso horário', () => {
  it('"hoje" começa à meia-noite local do evento, não à meia-noite UTC', () => {
    // 02:30 UTC de 13/11 = 23:30 de 12/11 na Bahia (UTC-3).
    const at = new Date('2026-11-13T02:30:00Z');
    assert.equal(localDateKey(at, 'America/Bahia'), '2026-11-12');
    assert.equal(startOfLocalDay(at, 'America/Bahia').toISOString(), '2026-11-12T03:00:00.000Z');
    assert.equal(startOfLocalDay(at, 'UTC').toISOString(), '2026-11-13T00:00:00.000Z');
  });

  it('sem evento em andamento, as estatísticas são do dia local', async () => {
    const stats = await api(base, 'GET', '/api/stats/realtime');
    assert.equal(stats.body.scope, 'day');
    assert.equal(stats.body.timezone, 'America/Bahia');
    assert.equal(stats.body.occupancy.reliable, false);
  });
});
