import { Prisma, type MonitoredEvent } from '@prisma/client';
import { prisma } from './prisma.js';

export const DEFAULT_SCOPE = 'default';

export function scopeKeyFor(eventId: string | null | undefined): string {
  return eventId ?? DEFAULT_SCOPE;
}

export async function getActiveEvent(): Promise<MonitoredEvent | null> {
  return prisma.monitoredEvent.findFirst({ where: { status: 'ACTIVE' }, orderBy: { startedAt: 'desc' } });
}

/**
 * Evento ao qual uma passagem pertence: o que estava em andamento no instante
 * da passagem. Entregas atrasadas (fila da IA) caem no evento certo mesmo
 * depois de ele ter sido encerrado.
 */
export async function findEventAt(at: Date): Promise<MonitoredEvent | null> {
  return prisma.monitoredEvent.findFirst({
    where: {
      status: { in: ['ACTIVE', 'CLOSED'] },
      startedAt: { lte: at },
      OR: [{ closedAt: null }, { closedAt: { gte: at } }],
    },
    orderBy: { startedAt: 'desc' },
  });
}

/** Linha de contagem efetiva da câmera: a do evento, ou a padrão. */
export async function resolveCountingLine(cameraId: string, eventId: string | null) {
  if (eventId) {
    const specific = await prisma.countingLine.findUnique({
      where: { cameraId_scopeKey: { cameraId, scopeKey: eventId } },
    });
    if (specific) return specific;
  }
  return prisma.countingLine.findUnique({
    where: { cameraId_scopeKey: { cameraId, scopeKey: DEFAULT_SCOPE } },
  });
}

async function eventCameraIds(event: MonitoredEvent): Promise<string[]> {
  const links = await prisma.monitoredEventCamera.findMany({ where: { eventId: event.id } });
  if (links.length > 0) return links.map((l) => l.cameraId);
  const cameras = await prisma.camera.findMany({ where: { enabled: true }, select: { id: true } });
  return cameras.map((c) => c.id);
}

export interface Coverage {
  activeCameras: number;
  totalCameras: number;
  countingLinesOnline: number;
  countingLinesTotal: number;
  exitCoverage: boolean;
  offlinePortals: { cameraId: string; portalName: string | null }[];
  warnings: string[];
}

/** Quanto das câmeras e portais do evento está realmente funcionando. */
export async function computeCoverage(event: MonitoredEvent | null): Promise<Coverage> {
  const cameraIds = event
    ? await eventCameraIds(event)
    : (await prisma.camera.findMany({ where: { enabled: true }, select: { id: true } })).map((c) => c.id);
  const cameras = await prisma.camera.findMany({ where: { id: { in: cameraIds } } });
  const online = new Set(cameras.filter((c) => c.status === 'ONLINE').map((c) => c.id));

  const lines = [];
  for (const cameraId of cameraIds) {
    const line = await resolveCountingLine(cameraId, event?.id ?? null);
    if (line && line.enabled) lines.push(line);
  }
  const onlineLines = lines.filter((l) => online.has(l.cameraId));
  const exitCoverage = onlineLines.some((l) => l.mode !== 'ENTRY_ONLY');
  const offlinePortals = lines
    .filter((l) => !online.has(l.cameraId))
    .map((l) => ({ cameraId: l.cameraId, portalName: l.portalName }));

  const warnings: string[] = [];
  if (lines.length === 0) warnings.push('Nenhuma linha de contagem ativa: entradas e saídas não estão sendo medidas.');
  if (offlinePortals.length > 0) warnings.push(`${offlinePortals.length} portal(is) sem sinal: passagens nesses pontos não estão sendo contadas.`);
  if (lines.length > 0 && !exitCoverage) warnings.push('Nenhum portal ativo conta saídas: a ocupação tende a ficar superestimada.');

  return {
    activeCameras: online.size,
    totalCameras: cameraIds.length,
    countingLinesOnline: onlineLines.length,
    countingLinesTotal: lines.length,
    exitCoverage,
    offlinePortals,
    warnings,
  };
}

export interface EventTotals {
  entries: number;
  exits: number;
  adjustments: number;
  estimatedOccupancy: number;
  distinctPeopleWithPassage: number;
}

export async function computeTotals(event: MonitoredEvent, until?: Date): Promise<EventTotals> {
  const timeFilter = until ? { timestamp: { lte: until } } : {};
  const [entries, exits, adjustments, distinct] = await Promise.all([
    prisma.accessEvent.count({ where: { eventId: event.id, eventType: 'ENTRY', ...timeFilter } }),
    prisma.accessEvent.count({ where: { eventId: event.id, eventType: 'EXIT', ...timeFilter } }),
    prisma.operatorAdjustment.aggregate({
      where: { eventId: event.id, ...(until ? { at: { lte: until } } : {}) },
      _sum: { delta: true },
    }),
    prisma.accessEvent.groupBy({
      by: ['globalId'],
      where: { eventId: event.id, globalId: { not: null }, ...timeFilter },
    }),
  ]);
  const adjustmentSum = adjustments._sum.delta ?? 0;
  return {
    entries,
    exits,
    adjustments: adjustmentSum,
    // Estimativa: pode ficar negativa se saídas forem contadas sem as entradas
    // correspondentes; nunca exibimos valor abaixo de zero.
    estimatedOccupancy: Math.max(0, event.initialOccupancy + entries - exits + adjustmentSum),
    distinctPeopleWithPassage: distinct.length,
  };
}

/** Grava a amostra de ocupação do minuto atual (idempotente por minuto). */
export async function sampleOccupancy(event: MonitoredEvent, at = new Date()) {
  const minute = new Date(Math.floor(at.getTime() / 60000) * 60000);
  const [totals, coverage] = await Promise.all([computeTotals(event, at), computeCoverage(event)]);
  const data = {
    entries: totals.entries,
    exits: totals.exits,
    adjustments: totals.adjustments,
    estimatedOccupancy: totals.estimatedOccupancy,
    activeCameras: coverage.activeCameras,
    countingLinesOnline: coverage.countingLinesOnline,
    countingLinesTotal: coverage.countingLinesTotal,
    exitCoverage: coverage.exitCoverage,
  };
  return prisma.occupancySample.upsert({
    where: { eventId_at: { eventId: event.id, at: minute } },
    update: data,
    create: { eventId: event.id, at: minute, ...data },
  });
}

interface HourRow { hour: Date; eventType: 'ENTRY' | 'EXIT'; total: bigint }
interface PortalRow { cameraId: string; countingLineId: string | null; eventType: 'ENTRY' | 'EXIT'; total: bigint }

/** Consolidado do evento para histórico e relatórios. */
export async function computeSummary(event: MonitoredEvent) {
  const totals = await computeTotals(event);

  const hourly = await prisma.$queryRaw<HourRow[]>(Prisma.sql`
    SELECT date_trunc('hour', ("timestamp" AT TIME ZONE 'UTC') AT TIME ZONE ${event.timezone}) AS hour,
           "eventType", COUNT(*)::bigint AS total
    FROM access_events WHERE "eventId" = ${event.id}
    GROUP BY 1, 2 ORDER BY 1`);
  const byHour = new Map<string, { hour: string; entries: number; exits: number }>();
  for (const row of hourly) {
    // date_trunc devolve hora local sem fuso; o driver a entrega como se fosse UTC.
    const key = row.hour.toISOString().slice(0, 13).replace('T', ' ') + ':00';
    const item = byHour.get(key) ?? { hour: key, entries: 0, exits: 0 };
    if (row.eventType === 'ENTRY') item.entries += Number(row.total); else item.exits += Number(row.total);
    byHour.set(key, item);
  }
  const hours = [...byHour.values()];
  const busiest = hours.reduce<typeof hours[number] | null>(
    (best, h) => (!best || h.entries + h.exits > best.entries + best.exits ? h : best), null);

  const portalRows = await prisma.$queryRaw<PortalRow[]>(Prisma.sql`
    SELECT "cameraId", "countingLineId", "eventType", COUNT(*)::bigint AS total
    FROM access_events WHERE "eventId" = ${event.id}
    GROUP BY 1, 2, 3`);
  const lines = await prisma.countingLine.findMany({
    where: { id: { in: portalRows.map((r) => r.countingLineId).filter((x): x is string => !!x) } },
  });
  const portals = new Map<string, { cameraId: string; countingLineId: string | null; portalName: string | null; entries: number; exits: number }>();
  for (const row of portalRows) {
    const key = `${row.cameraId}|${row.countingLineId ?? ''}`;
    const item = portals.get(key) ?? {
      cameraId: row.cameraId,
      countingLineId: row.countingLineId,
      portalName: lines.find((l) => l.id === row.countingLineId)?.portalName ?? null,
      entries: 0, exits: 0,
    };
    if (row.eventType === 'ENTRY') item.entries += Number(row.total); else item.exits += Number(row.total);
    portals.set(key, item);
  }

  const peak = await prisma.occupancySample.findFirst({
    where: { eventId: event.id },
    orderBy: [{ estimatedOccupancy: 'desc' }, { at: 'asc' }],
  });

  const logs = await prisma.cameraStatusLog.findMany({ where: { eventId: event.id }, orderBy: { at: 'asc' } });
  const downtime: { cameraId: string; from: Date; to: Date | null; status: string; error: string | null }[] = [];
  const openDown = new Map<string, (typeof downtime)[number]>();
  for (const log of logs) {
    const down = log.status !== 'processing';
    const open = openDown.get(log.cameraId);
    if (down && !open) {
      const item = { cameraId: log.cameraId, from: log.at, to: null, status: log.status, error: log.error };
      downtime.push(item);
      openDown.set(log.cameraId, item);
    } else if (!down && open) {
      open.to = log.at;
      openDown.delete(log.cameraId);
    }
  }

  return {
    eventId: event.id,
    computedAt: new Date().toISOString(),
    totals,
    peakOccupancy: peak ? { value: peak.estimatedOccupancy, at: peak.at } : null,
    busiestHour: busiest,
    hourly: hours,
    portals: [...portals.values()],
    cameraDowntime: downtime,
    notes: [
      'Ocupação é uma estimativa: ocupação inicial + entradas - saídas + ajustes manuais.',
      'Pessoas distintas consideram apenas IDs internos com passagem registrada; não representam identidade civil.',
    ],
  };
}
