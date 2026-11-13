import { Router, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../services/prisma.js';
import { DEFAULT_TIMEZONE, localDateKey, timezoneOffsetMs } from '../services/timezone.js';
import { loadAreaConfig } from '../services/occupancy.js';
import {
  buildPeriodReport, listPassages, parseRange, passageWhere, resolveScope, STATUS_LABEL,
  type PeriodReport, type ReportRange,
} from '../services/reports.js';
import { buildXlsx, LocalDateTime, type Cell } from '../services/xlsx.js';

export const reportsRouter = Router();

/** Limite de linhas na aba "Passagens" (o Excel aceita ~1 milhão). */
export const EXPORT_PASSAGE_LIMIT = 200_000;

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const baseQuery = z.object({
  from: dateKey.optional(),
  to: dateKey.optional(),
  scope: z.string().max(80).optional(),
});

function rangeFrom(query: unknown): { range: ReportRange; scope?: string } {
  const q = baseQuery.parse(query);
  const today = localDateKey(new Date(), DEFAULT_TIMEZONE);
  const from = q.from ?? q.to ?? today;
  const to = q.to ?? from;
  return { range: parseRange(from, to, DEFAULT_TIMEZONE), scope: q.scope };
}

function fail(res: Response, error: unknown) {
  if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  if (error instanceof RangeError) return res.status(400).json({ error: error.message });
  return res.status(500).json({ error: (error as Error).message });
}

// Totais por hora, por dia e por câmera, e quedas das câmeras no período.
reportsRouter.get('/summary', async (req, res) => {
  try {
    const { range, scope } = rangeFrom(req.query);
    return res.json(await buildPeriodReport(range, scope));
  } catch (error) {
    return fail(res, error);
  }
});

// Passagens do período, paginadas no servidor (sem fotos nem ID de pessoa).
reportsRouter.get('/passages', async (req, res) => {
  try {
    const { range, scope } = rangeFrom(req.query);
    const extra = z.object({
      type: z.enum(['ENTRY', 'EXIT']).optional(),
      offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }).parse(req.query);
    const cameras = await prisma.camera.findMany({ select: { id: true, name: true, location: true, enabled: true, status: true } });
    const resolved = resolveScope(scope ?? 'all', cameras, loadAreaConfig());
    const { total, rows } = await listPassages({ range, cameraIds: resolved.cameraIds, type: extra.type }, extra.offset, extra.limit);
    return res.json({ total, offset: extra.offset, limit: extra.limit, rows });
  } catch (error) {
    return fail(res, error);
  }
});

const ROLE_LABEL = { site: 'Portão do local', area: 'Porta de área interna', none: 'Não soma na ocupação' } as const;

function minutes(ms: number) {
  return Math.round(ms / 6000) / 10;
}

function hhmm(ms: number) {
  const total = Math.round(ms / 60000);
  return `${Math.floor(total / 60)}h${String(total % 60).padStart(2, '0')}`;
}

export function buildReportWorkbook(
  report: PeriodReport,
  passages: { id: number; timestamp: Date; eventType: string; confidence: number | null; source: string; camera: { name: string; location: string } }[],
  truncated: boolean,
  generatedAt = new Date(),
): Buffer {
  const tz = report.range.timezone;
  const local = (d: Date) => new LocalDateTime(d, timezoneOffsetMs(d, tz));
  const fmtDate = (key: string) => `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)}`;

  // ---- Resumo
  const summary: Cell[][] = [];
  const bold: number[] = [];
  summary.push(['Relatório de passagens — VIZORA']);
  summary.push(['Período', report.range.from === report.range.to ? fmtDate(report.range.from) : `${fmtDate(report.range.from)} a ${fmtDate(report.range.to)}`]);
  summary.push(['Fuso horário', tz]);
  summary.push(['Gerado em', local(generatedAt)]);
  summary.push(['Totais por hora/dia', report.scope.label]);
  if (report.scope.note) summary.push(['Observação', report.scope.note]);
  summary.push([]);
  bold.push(summary.length); summary.push(['Totais do período']);
  summary.push(['Entradas', report.totals.entries]);
  summary.push(['Saídas', report.totals.exits]);
  summary.push(['Hora de maior movimento', report.busiestHour ? `${fmtDate(report.busiestHour.hour.slice(0, 10))} ${report.busiestHour.hour.slice(11, 13)}h (${report.busiestHour.passages} passagens)` : 'Sem passagens']);
  summary.push([]);
  bold.push(summary.length);
  summary.push(['Câmera', 'Local', 'Papel na ocupação', 'Entradas', 'Saídas', 'Tempo sem contar', 'Quedas', 'Situação atual']);
  for (const c of report.cameras) {
    summary.push([
      c.name, c.location, c.role === 'area' && c.area ? `${ROLE_LABEL.area}: ${c.area}` : ROLE_LABEL[c.role],
      c.entries, c.exits, c.downtimeMs ? hhmm(c.downtimeMs) : '0h00', c.downtimeCount,
      !c.enabled ? 'Desligada' : c.status === 'ONLINE' ? 'Online' : c.status === 'WARNING' ? 'Com alerta' : 'Offline',
    ]);
  }
  summary.push([]);
  bold.push(summary.length); summary.push(['Notas']);
  summary.push(['As passagens de todas as câmeras ficam registradas; só os portões do local mudam a ocupação geral.']);
  summary.push(['Câmeras de corredor ou internas podem contar a mesma pessoa mais de uma vez.']);
  summary.push([report.statusLogSince
    ? `Quedas de câmera só são conhecidas a partir de ${fmtDate(localDateKey(new Date(report.statusLogSince), tz))} (início do registro de situação) e enquanto o serviço de IA estava no ar.`
    : 'Não há registro de situação das câmeras: quedas não podem ser calculadas.']);
  summary.push(['Interrupções de menos de 1 minuto (como a conexão inicial da câmera) não entram em "Quedas de câmera".']);
  summary.push(['Por privacidade, a planilha não inclui fotos nem identificadores de pessoas.']);
  if (truncated) summary.push([`A aba "Passagens" foi limitada às primeiras ${EXPORT_PASSAGE_LIMIT.toLocaleString('pt-BR')} linhas; os totais acima consideram todas.`]);

  // ---- Por hora
  const hourly: Cell[][] = [['Data', 'Hora', 'Entradas', 'Saídas', 'Entradas − saídas']];
  for (const h of report.hourly) hourly.push([fmtDate(h.hour.slice(0, 10)), `${h.hour.slice(11, 13)}:00`, h.entries, h.exits, h.entries - h.exits]);

  // ---- Por dia
  const daily: Cell[][] = [['Data', 'Entradas', 'Saídas', 'Entradas − saídas', 'Hora de maior movimento', 'Passagens nessa hora']];
  for (const d of report.daily) daily.push([fmtDate(d.date), d.entries, d.exits, d.entries - d.exits, d.busiestHour ?? '—', d.busiestHourPassages]);

  // ---- Passagens
  const passageRows: Cell[][] = [['Nº', 'Data e hora', 'Câmera', 'Local', 'Direção', 'Confiança (%)', 'Origem']];
  for (const p of passages) {
    passageRows.push([
      p.id, local(p.timestamp), p.camera.name, p.camera.location, p.eventType === 'ENTRY' ? 'Entrada' : 'Saída',
      p.confidence != null ? Math.round(p.confidence * 1000) / 10 : null, p.source === 'MANUAL' ? 'Manual' : 'IA',
    ]);
  }

  // ---- Quedas
  const down: Cell[][] = [['Câmera', 'Início', 'Fim', 'Duração (min)', 'Situação', 'Detalhe']];
  for (const d of report.downtime) {
    down.push([d.cameraName, local(new Date(d.from)), d.ongoing ? 'Em andamento' : local(new Date(d.to)), minutes(d.durationMs), STATUS_LABEL[d.status] ?? d.status, d.error ?? '']);
  }

  return buildXlsx([
    { name: 'Resumo', rows: summary, widths: [30, 22, 30, 11, 11, 16, 9, 14], headerRows: 0, boldRows: [0, ...bold] },
    { name: 'Por hora', rows: hourly, widths: [12, 8, 11, 11, 17] },
    { name: 'Por dia', rows: daily, widths: [12, 11, 11, 17, 24, 20] },
    { name: 'Passagens', rows: passageRows, widths: [9, 20, 26, 24, 10, 14, 9] },
    { name: 'Quedas de câmera', rows: down, widths: [26, 20, 20, 14, 36, 50] },
  ]);
}

// Planilha Excel do período: resumo, por hora, por dia, passagens e quedas.
reportsRouter.get('/export.xlsx', async (req, res) => {
  try {
    const { range, scope } = rangeFrom(req.query);
    const report = await buildPeriodReport(range, scope);
    const rows = await prisma.accessEvent.findMany({
      where: passageWhere({ range, cameraIds: null }),
      orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
      take: EXPORT_PASSAGE_LIMIT + 1,
      select: { id: true, timestamp: true, eventType: true, confidence: true, source: true, camera: { select: { name: true, location: true } } },
    });
    const truncated = rows.length > EXPORT_PASSAGE_LIMIT;
    const file = buildReportWorkbook(report, truncated ? rows.slice(0, EXPORT_PASSAGE_LIMIT) : rows, truncated);
    const name = range.from === range.to ? `vizora-passagens-${range.from}.xlsx` : `vizora-passagens-${range.from}_a_${range.to}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(file);
  } catch (error) {
    return fail(res, error);
  }
});
