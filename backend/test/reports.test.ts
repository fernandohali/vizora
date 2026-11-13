// Relatórios por período e exportação Excel. DADOS SIMULADOS: as passagens e os
// estados de câmera são enviados pelo próprio teste, no banco *_test.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'zlib';
import { api, prisma, resetDatabase, startServer, uid } from './helpers.js';
import { buildXlsx, crc32, excelSerial, LocalDateTime } from '../src/services/xlsx.js';
import { buildDaily, buildDowntime, buildHourly, hourKeys, parseRange } from '../src/services/reports.js';
import { saveAreaConfig } from '../src/services/occupancy.js';

/** Lê um ZIP pelo diretório central e devolve {nome: conteúdo}. */
function unzip(buf: Buffer): Record<string, string> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end > 0, 'fim do diretório central não encontrado');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i += 1) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const localNameLen = buf.readUInt16LE(local + 26);
    const localExtra = buf.readUInt16LE(local + 28);
    const start = local + 30 + localNameLen + localExtra;
    const data = method === 8 ? inflateRawSync(buf.subarray(start, start + size)) : buf.subarray(start, start + size);
    assert.equal(crc32(data), crc, `CRC de ${name}`);
    out[name] = data.toString('utf8');
    p += 46 + nameLen;
  }
  return out;
}

describe('gerador xlsx', () => {
  it('crc32 confere com o valor de referência', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  });

  it('monta um pacote válido com abas, textos escapados e datas', () => {
    const at = new Date('2026-11-10T12:30:00Z');
    const file = buildXlsx([
      { name: 'Resumo', rows: [['Nome', 'Valor'], ['A & B <c>', 3], ['Quando', new LocalDateTime(at, -3 * 3600_000)]] },
      { name: 'Resumo', rows: [['x']] },
    ]);
    const files = unzip(file);
    assert.ok(files['[Content_Types].xml'].includes('sheet2.xml'));
    assert.ok(files['xl/workbook.xml'].includes('name="Resumo"'));
    assert.ok(files['xl/workbook.xml'].includes('name="Resumo (2)"'), 'nomes de aba repetidos são renomeados');
    const sheet = files['xl/worksheets/sheet1.xml'];
    assert.ok(sheet.includes('A &amp; B &lt;c&gt;'));
    assert.ok(sheet.includes('<v>3</v>'));
    // 09:30 local de 10/11/2026 → serial 46336 + 9.5/24
    assert.ok(Math.abs(excelSerial(new LocalDateTime(at, -3 * 3600_000)) - (46336 + 9.5 / 24)) < 1e-9);
  });
});

describe('períodos e agregação', () => {
  it('converte datas locais (America/Bahia) em instantes UTC', () => {
    const r = parseRange('2026-11-10', '2026-11-10', 'America/Bahia');
    assert.equal(r.startAt.toISOString(), '2026-11-10T03:00:00.000Z');
    assert.equal(r.endAt.toISOString(), '2026-11-11T03:00:00.000Z');
    assert.equal(hourKeys(r).length, 24);
    assert.equal(hourKeys(r)[0], '2026-11-10 00');
  });

  it('recusa datas inválidas e períodos invertidos', () => {
    assert.throws(() => parseRange('2026-02-30', '2026-03-01'), RangeError);
    assert.throws(() => parseRange('2026-11-10', '2026-11-09'), RangeError);
    assert.throws(() => parseRange('2025-01-01', '2026-12-31'), RangeError);
  });

  it('soma por hora e por dia respeitando o escopo', () => {
    const r = parseRange('2026-11-10', '2026-11-11', 'America/Bahia');
    const counts = [
      { hour: '2026-11-10 08', cameraId: 'a', eventType: 'ENTRY' as const, n: 5 },
      { hour: '2026-11-10 08', cameraId: 'b', eventType: 'ENTRY' as const, n: 7 },
      { hour: '2026-11-10 17', cameraId: 'a', eventType: 'EXIT' as const, n: 4 },
      { hour: '2026-11-11 09', cameraId: 'a', eventType: 'ENTRY' as const, n: 2 },
    ];
    const onlyA = buildHourly(hourKeys(r), counts, ['a']);
    assert.equal(onlyA.length, 48);
    assert.deepEqual(onlyA.find((h) => h.hour === '2026-11-10 08'), { hour: '2026-11-10 08', entries: 5, exits: 0 });
    const daily = buildDaily(onlyA);
    assert.deepEqual(daily.map((d) => [d.date, d.entries, d.exits, d.busiestHour]), [
      ['2026-11-10', 5, 4, '08h'],
      ['2026-11-11', 2, 0, '09h'],
    ]);
    const all = buildHourly(hourKeys(r), counts, null);
    assert.equal(all.find((h) => h.hour === '2026-11-10 08')!.entries, 12);
  });

  it('calcula quedas de câmera, inclusive a que já começou fora do ar', () => {
    const r = parseRange('2026-11-10', '2026-11-10', 'America/Bahia');
    const t = (hhmm: string) => new Date(`2026-11-10T${hhmm}:00-03:00`);
    const before = [{ cameraId: 'a', at: new Date('2026-11-09T20:00:00Z'), status: 'reconnecting', error: 'sem rede' }];
    const logs = [
      { cameraId: 'a', at: t('01:00'), status: 'processing', error: null },
      { cameraId: 'b', at: t('10:00'), status: 'processing', error: null },
      { cameraId: 'b', at: t('11:00'), status: 'connecting', error: null },
      { cameraId: 'b', at: t('11:01'), status: 'error', error: 'falhou' },
      { cameraId: 'b', at: t('11:30'), status: 'processing', error: null },
      { cameraId: 'b', at: t('20:00'), status: 'reconnecting', error: 'sem resposta' },
      // Conexão inicial de 20 s: não é queda.
      { cameraId: 'c', at: t('12:00'), status: 'connecting', error: null },
      { cameraId: 'c', at: new Date(t('12:00').getTime() + 20_000), status: 'processing', error: null },
    ];
    const down = buildDowntime(r, before, logs, t('21:00'));
    assert.deepEqual(down.map((d) => [d.cameraId, d.durationMs / 60000, d.status, d.error, d.ongoing]), [
      ['a', 60, 'reconnecting', 'sem rede', false],
      ['b', 30, 'error', 'falhou', false],
      ['b', 60, 'reconnecting', 'sem resposta', true],
    ]);
  });
});

describe('API de relatórios', () => {
  let base = '';
  let close: () => Promise<void>;
  before(async () => { ({ base, close } = await startServer()); });
  after(async () => { await close(); await prisma.$disconnect(); });
  beforeEach(async () => {
    await resetDatabase();
    saveAreaConfig({ version: 1, cameras: { 'cam-a': { role: 'site' } }, setPoints: [] });
  });

  async function passage(cameraId: string, eventType: 'ENTRY' | 'EXIT', timestamp: string) {
    const res = await api(base, 'POST', '/api/events', { passageUid: uid(), cameraId, eventType, timestamp, confidence: 0.9 });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  }

  it('resume o dia pelos portões do local, por câmera e sem contar outro dia', async () => {
    await passage('cam-a', 'ENTRY', '2026-11-10T08:10:00-03:00');
    await passage('cam-a', 'ENTRY', '2026-11-10T08:40:00-03:00');
    await passage('cam-a', 'EXIT', '2026-11-10T17:05:00-03:00');
    await passage('cam-b', 'ENTRY', '2026-11-10T08:15:00-03:00');
    await passage('cam-a', 'ENTRY', '2026-11-09T23:59:00-03:00'); // dia anterior
    const res = await api(base, 'GET', '/api/reports/summary?from=2026-11-10&to=2026-11-10');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.scope.kind, 'site');
    assert.deepEqual(res.body.totals, { entries: 2, exits: 1 });
    assert.deepEqual(res.body.busiestHour, { hour: '2026-11-10 08', passages: 2 });
    assert.equal(res.body.hourly.length, 24);
    const camB = res.body.cameras.find((c: any) => c.id === 'cam-b');
    assert.deepEqual([camB.entries, camB.exits, camB.role], [1, 0, 'none']);

    const all = await api(base, 'GET', '/api/reports/summary?from=2026-11-10&to=2026-11-10&scope=all');
    assert.deepEqual(all.body.totals, { entries: 3, exits: 1 });
    const one = await api(base, 'GET', '/api/reports/summary?from=2026-11-10&scope=cam-b');
    assert.deepEqual(one.body.totals, { entries: 1, exits: 0 });
  });

  it('pagina as passagens no servidor e filtra por direção', async () => {
    for (let i = 0; i < 7; i += 1) await passage('cam-a', i % 2 ? 'EXIT' : 'ENTRY', `2026-11-10T09:0${i}:00-03:00`);
    const page1 = await api(base, 'GET', '/api/reports/passages?from=2026-11-10&limit=5');
    assert.equal(page1.body.total, 7);
    assert.equal(page1.body.rows.length, 5);
    assert.equal(page1.body.rows[0].camera.name, 'Portão A');
    assert.equal('snapshotPath' in page1.body.rows[0], false, 'sem fotos na listagem');
    const page2 = await api(base, 'GET', '/api/reports/passages?from=2026-11-10&limit=5&offset=5');
    assert.equal(page2.body.rows.length, 2);
    const exits = await api(base, 'GET', '/api/reports/passages?from=2026-11-10&type=EXIT');
    assert.equal(exits.body.total, 3);
  });

  it('recusa parâmetros inválidos com 400', async () => {
    assert.equal((await api(base, 'GET', '/api/reports/summary?from=13/11/2026')).status, 400);
    assert.equal((await api(base, 'GET', '/api/reports/summary?from=2026-11-11&to=2026-11-10')).status, 400);
    assert.equal((await api(base, 'GET', '/api/reports/summary?scope=cam-inexistente')).status, 400);
  });

  it('exporta uma planilha Excel com as cinco abas e os dados reais do banco', async () => {
    await passage('cam-a', 'ENTRY', '2026-11-10T08:10:00-03:00');
    await passage('cam-b', 'EXIT', '2026-11-10T10:00:00-03:00');
    await prisma.cameraStatusLog.createMany({
      data: [
        { cameraId: 'cam-b', at: new Date('2026-11-10T11:00:00-03:00'), status: 'reconnecting', error: 'Câmera fora da rede' },
        { cameraId: 'cam-b', at: new Date('2026-11-10T11:20:00-03:00'), status: 'processing' },
      ],
    });
    const response = await fetch(`${base}/api/reports/export.xlsx?from=2026-11-10&to=2026-11-10`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(response.headers.get('content-disposition') ?? '', /vizora-passagens-2026-11-10\.xlsx/);
    const files = unzip(Buffer.from(await response.arrayBuffer()));
    const workbook = files['xl/workbook.xml'];
    for (const name of ['Resumo', 'Por hora', 'Por dia', 'Passagens', 'Quedas de câmera']) assert.ok(workbook.includes(`name="${name}"`), name);
    const passages = files['xl/worksheets/sheet4.xml'];
    assert.ok(passages.includes('Portão A') && passages.includes('Portão B'));
    assert.equal((passages.match(/<row /g) ?? []).length, 3, 'cabeçalho + 2 passagens');
    const down = files['xl/worksheets/sheet5.xml'];
    assert.ok(down.includes('Câmera fora da rede'));
    assert.ok(down.includes('<v>20</v>'), 'queda de 20 minutos');
    assert.ok(!files['xl/worksheets/sheet1.xml'].includes('snapshot'));
  });
});
