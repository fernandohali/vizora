// Relatórios do histórico de passagens: por hora, por dia, por câmera e quedas
// das câmeras, num período escolhido. Tudo vem do banco (access_events e
// camera_status_logs); nada é estimado nem preenchido artificialmente.
import { prisma } from './prisma.js';
import { DEFAULT_TIMEZONE, startOfLocalDay, timezoneOffsetMs } from './timezone.js';
import { loadAreaConfig, type AreaConfigFile } from './occupancy.js';

export const MAX_RANGE_DAYS = 366;

export interface ReportRange {
  from: string; // AAAA-MM-DD (inclusivo)
  to: string; // AAAA-MM-DD (inclusivo)
  startAt: Date;
  endAt: Date; // exclusivo: meia-noite local do dia seguinte a `to`
  timezone: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function localMidnight(dateKey: string, tz: string): Date {
  const m = DATE_RE.exec(dateKey);
  if (!m) throw new RangeError(`Data inválida: ${dateKey} (use AAAA-MM-DD)`);
  const noonUtc = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  if (Number.isNaN(noonUtc.getTime()) || noonUtc.getUTCDate() !== Number(m[3])) throw new RangeError(`Data inválida: ${dateKey}`);
  return startOfLocalDay(noonUtc, tz);
}

function nextDayKey(dateKey: string): string {
  const m = DATE_RE.exec(dateKey)!;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1, 12));
  return d.toISOString().slice(0, 10);
}

export function parseRange(from: string, to: string, tz = DEFAULT_TIMEZONE): ReportRange {
  const startAt = localMidnight(from, tz);
  const endAt = localMidnight(nextDayKey(to), tz);
  if (endAt <= startAt) throw new RangeError('A data final precisa ser igual ou posterior à inicial.');
  const days = (endAt.getTime() - startAt.getTime()) / 86_400_000;
  if (days > MAX_RANGE_DAYS + 1) throw new RangeError(`Período máximo de ${MAX_RANGE_DAYS} dias.`);
  return { from, to, startAt, endAt, timezone: tz };
}

/** "AAAA-MM-DD HH" no relógio local. */
export function localHourKey(date: Date, tz: string): string {
  const shifted = new Date(date.getTime() + timezoneOffsetMs(date, tz));
  return shifted.toISOString().slice(0, 13).replace('T', ' ');
}

/** Todas as horas locais do período, em ordem, sem repetir (cobre horário de verão). */
export function hourKeys(range: ReportRange): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (let t = range.startAt.getTime(); t < range.endAt.getTime(); t += 3_600_000) {
    const key = localHourKey(new Date(t), range.timezone);
    if (!seen.has(key)) { seen.add(key); keys.push(key); }
  }
  return keys;
}

// ---------------------------------------------------------------- escopo

/**
 * O que somar nos totais por hora/dia:
 *  - "site": só os portões do local (o mesmo número do painel de fluxo);
 *  - "all": todas as câmeras (a mesma pessoa pode ser contada em mais de uma);
 *  - id de uma câmera.
 */
export type ReportScope = { kind: 'site' | 'all' | 'camera'; cameraIds: string[] | null; label: string; note: string | null };

export interface CameraInfo { id: string; name: string; location: string; enabled: boolean; status: string }

export function resolveScope(scope: string | undefined, cameras: CameraInfo[], cfg: AreaConfigFile): ReportScope {
  const requested = scope || 'site';
  if (requested === 'all') {
    return { kind: 'all', cameraIds: null, label: 'Todas as câmeras', note: 'Soma de todas as câmeras: a mesma pessoa pode aparecer em mais de uma (ex.: portão e corredor).' };
  }
  if (requested === 'site') {
    const site = cameras.filter((c) => cfg.cameras[c.id]?.role === 'site').map((c) => c.id);
    if (site.length === 0) {
      return { kind: 'all', cameraIds: null, label: 'Todas as câmeras', note: 'Nenhuma câmera marcada como portão do local: somando todas as câmeras.' };
    }
    const names = cameras.filter((c) => site.includes(c.id)).map((c) => c.name).join(', ');
    return { kind: 'site', cameraIds: site, label: `Portões do local (${names})`, note: null };
  }
  const camera = cameras.find((c) => c.id === requested);
  if (!camera) throw new RangeError(`Câmera não encontrada: ${requested}`);
  return { kind: 'camera', cameraIds: [camera.id], label: camera.name, note: null };
}

// ---------------------------------------------------------------- agregação

export interface HourRow { hour: string; entries: number; exits: number }
export interface DayRow { date: string; entries: number; exits: number; busiestHour: string | null; busiestHourPassages: number }

interface CountRow { hour: string; cameraId: string; eventType: 'ENTRY' | 'EXIT'; n: number }

async function countsByHour(range: ReportRange): Promise<CountRow[]> {
  // "timestamp" é gravado em UTC sem fuso (padrão do Prisma).
  return prisma.$queryRawUnsafe<CountRow[]>(
    `SELECT to_char(("timestamp" AT TIME ZONE 'UTC') AT TIME ZONE $3, 'YYYY-MM-DD HH24') AS hour,
            "cameraId", "eventType"::text AS "eventType", count(*)::int AS n
       FROM access_events
      WHERE "timestamp" >= ($1::timestamptz AT TIME ZONE 'UTC')
        AND "timestamp" <  ($2::timestamptz AT TIME ZONE 'UTC')
      GROUP BY 1, 2, 3`,
    range.startAt.toISOString(), range.endAt.toISOString(), range.timezone,
  );
}

export function buildHourly(keys: string[], counts: CountRow[], cameraIds: string[] | null): HourRow[] {
  const map = new Map<string, HourRow>(keys.map((hour) => [hour, { hour, entries: 0, exits: 0 }]));
  for (const row of counts) {
    if (cameraIds && !cameraIds.includes(row.cameraId)) continue;
    let target = map.get(row.hour);
    if (!target) { target = { hour: row.hour, entries: 0, exits: 0 }; map.set(row.hour, target); }
    if (row.eventType === 'ENTRY') target.entries += row.n; else target.exits += row.n;
  }
  return [...map.values()].sort((a, b) => a.hour.localeCompare(b.hour));
}

export function buildDaily(hourly: HourRow[]): DayRow[] {
  const days = new Map<string, DayRow>();
  for (const h of hourly) {
    const date = h.hour.slice(0, 10);
    const day = days.get(date) ?? { date, entries: 0, exits: 0, busiestHour: null, busiestHourPassages: 0 };
    day.entries += h.entries;
    day.exits += h.exits;
    const total = h.entries + h.exits;
    if (total > day.busiestHourPassages) { day.busiestHourPassages = total; day.busiestHour = `${h.hour.slice(11, 13)}h`; }
    days.set(date, day);
  }
  return [...days.values()];
}

// ---------------------------------------------------------------- quedas

export interface StatusLogRow { cameraId: string; at: Date; status: string; error: string | null }

export interface Downtime {
  cameraId: string;
  from: Date;
  to: Date;
  ongoing: boolean;
  status: string;
  error: string | null;
  durationMs: number;
}

/** Interrupções menores que isso (ex.: a conexão inicial da câmera) não entram no relatório. */
export const MIN_DOWNTIME_MS = 60_000;

export const STATUS_LABEL: Record<string, string> = {
  connecting: 'Conectando',
  reconnecting: 'Sem sinal (reconectando)',
  error: 'Erro no processamento',
  stopped: 'Parada (desligada ou serviço reiniciado)',
};

/**
 * Períodos em que cada câmera NÃO estava processando (status diferente de
 * "processing"), recortados ao intervalo pedido. `before` é o último registro
 * de cada câmera antes do início, para saber se ela já começou fora do ar.
 */
export function buildDowntime(range: ReportRange, before: StatusLogRow[], logs: StatusLogRow[], now = new Date()): Downtime[] {
  const end = new Date(Math.min(range.endAt.getTime(), now.getTime()));
  const byCamera = new Map<string, StatusLogRow[]>();
  for (const row of before) byCamera.set(row.cameraId, [{ ...row, at: range.startAt }]);
  for (const row of [...logs].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    byCamera.set(row.cameraId, [...(byCamera.get(row.cameraId) ?? []), row]);
  }
  const result: Downtime[] = [];
  for (const [cameraId, rows] of byCamera) {
    let open: { from: Date; status: string; error: string | null } | null = null;
    for (const row of rows) {
      if (row.at >= end) break;
      if (row.status === 'processing') {
        if (open) {
          result.push({ cameraId, from: open.from, to: row.at, ongoing: false, status: open.status, error: open.error, durationMs: row.at.getTime() - open.from.getTime() });
          open = null;
        }
      } else if (!open) {
        open = { from: row.at, status: row.status, error: row.error };
      } else if (row.status !== 'connecting') {
        // Continua fora do ar: mostra o motivo mais recente (ex.: erro → sem rede).
        open.status = row.status;
        if (row.error) open.error = row.error;
      }
    }
    if (open && open.from < end) {
      result.push({ cameraId, from: open.from, to: end, ongoing: range.endAt > now, status: open.status, error: open.error, durationMs: end.getTime() - open.from.getTime() });
    }
  }
  return result.filter((d) => d.durationMs >= MIN_DOWNTIME_MS).sort((a, b) => a.from.getTime() - b.from.getTime());
}

async function statusLogs(range: ReportRange) {
  const [before, logs] = await Promise.all([
    prisma.$queryRawUnsafe<StatusLogRow[]>(
      `SELECT DISTINCT ON ("cameraId") "cameraId", at, status, error
         FROM camera_status_logs WHERE at < $1::timestamptz
        ORDER BY "cameraId", at DESC`,
      range.startAt.toISOString(),
    ),
    prisma.cameraStatusLog.findMany({
      where: { at: { gte: range.startAt, lt: range.endAt } },
      select: { cameraId: true, at: true, status: true, error: true },
      orderBy: { at: 'asc' },
    }),
  ]);
  return { before, logs };
}

// ---------------------------------------------------------------- relatório

export interface CameraReportRow {
  id: string;
  name: string;
  location: string;
  enabled: boolean;
  status: string;
  role: 'site' | 'area' | 'none';
  area: string | null;
  entries: number;
  exits: number;
  downtimeMs: number;
  downtimeCount: number;
}

export interface PeriodReport {
  range: { from: string; to: string; startAt: string; endAt: string; timezone: string };
  scope: { kind: ReportScope['kind']; label: string; note: string | null };
  totals: { entries: number; exits: number };
  busiestHour: { hour: string; passages: number } | null;
  hourly: HourRow[];
  daily: DayRow[];
  cameras: CameraReportRow[];
  downtime: (Omit<Downtime, 'from' | 'to'> & { cameraName: string; from: string; to: string })[];
  /** Primeiro registro de situação de câmera no banco (antes dele não há como saber quedas). */
  statusLogSince: string | null;
}

export async function buildPeriodReport(range: ReportRange, scopeParam?: string, now = new Date()): Promise<PeriodReport> {
  const cfg = loadAreaConfig();
  const cameras: CameraInfo[] = await prisma.camera.findMany({
    select: { id: true, name: true, location: true, enabled: true, status: true },
    orderBy: { name: 'asc' },
  });
  const scope = resolveScope(scopeParam, cameras, cfg);
  const [counts, status, firstLog] = await Promise.all([
    countsByHour(range),
    statusLogs(range),
    prisma.cameraStatusLog.findFirst({ orderBy: { at: 'asc' }, select: { at: true } }),
  ]);
  const hourly = buildHourly(hourKeys(range), counts, scope.cameraIds);
  const daily = buildDaily(hourly);
  const totals = hourly.reduce((acc, h) => ({ entries: acc.entries + h.entries, exits: acc.exits + h.exits }), { entries: 0, exits: 0 });
  let busiestHour: PeriodReport['busiestHour'] = null;
  for (const h of hourly) {
    const passages = h.entries + h.exits;
    if (passages > 0 && (!busiestHour || passages > busiestHour.passages)) busiestHour = { hour: h.hour, passages };
  }
  const downtime = buildDowntime(range, status.before, status.logs, now);
  const nameOf = new Map(cameras.map((c) => [c.id, c.name]));

  const perCamera = new Map<string, { entries: number; exits: number }>();
  for (const row of counts) {
    const acc = perCamera.get(row.cameraId) ?? { entries: 0, exits: 0 };
    if (row.eventType === 'ENTRY') acc.entries += row.n; else acc.exits += row.n;
    perCamera.set(row.cameraId, acc);
  }
  const cameraRows: CameraReportRow[] = cameras.map((c) => {
    const role = cfg.cameras[c.id]?.role ?? 'none';
    const down = downtime.filter((d) => d.cameraId === c.id);
    return {
      id: c.id,
      name: c.name,
      location: c.location,
      enabled: c.enabled,
      status: c.status,
      role,
      area: role === 'area' ? cfg.cameras[c.id]?.area ?? null : null,
      entries: perCamera.get(c.id)?.entries ?? 0,
      exits: perCamera.get(c.id)?.exits ?? 0,
      downtimeMs: down.reduce((sum, d) => sum + d.durationMs, 0),
      downtimeCount: down.length,
    };
  });

  return {
    range: { from: range.from, to: range.to, startAt: range.startAt.toISOString(), endAt: range.endAt.toISOString(), timezone: range.timezone },
    scope: { kind: scope.kind, label: scope.label, note: scope.note },
    totals,
    busiestHour,
    hourly,
    daily,
    cameras: cameraRows,
    downtime: downtime.map((d) => ({ ...d, cameraName: nameOf.get(d.cameraId) ?? d.cameraId, from: d.from.toISOString(), to: d.to.toISOString() })),
    statusLogSince: firstLog ? firstLog.at.toISOString() : null,
  };
}

// ---------------------------------------------------------------- passagens

export interface PassageQuery {
  range: ReportRange;
  cameraIds: string[] | null;
  type?: 'ENTRY' | 'EXIT';
}

export function passageWhere(q: PassageQuery) {
  return {
    timestamp: { gte: q.range.startAt, lt: q.range.endAt },
    ...(q.cameraIds ? { cameraId: { in: q.cameraIds } } : {}),
    ...(q.type ? { eventType: q.type } : {}),
  };
}

/** Lista as passagens do período, sem fotos nem identificadores de pessoa. */
export async function listPassages(q: PassageQuery, offset: number, limit: number) {
  const where = passageWhere(q);
  const [total, rows] = await Promise.all([
    prisma.accessEvent.count({ where }),
    prisma.accessEvent.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: limit,
      select: {
        id: true, cameraId: true, eventType: true, timestamp: true, confidence: true, source: true, validated: true,
        camera: { select: { name: true, location: true } },
      },
    }),
  ]);
  return { total, rows };
}
