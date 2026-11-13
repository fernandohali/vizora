// Ocupação persistente por área, calculada sempre a partir das passagens gravadas
// no banco (fonte da verdade). Reiniciar backend, IA ou navegador não perde nada:
// o valor é refeito do histórico a cada consulta.
//
// Áreas:
//   - "site": o local inteiro. Só as câmeras marcadas como portão do local somam.
//   - áreas internas (sala, auditório, biblioteca...): câmeras na porta da área.
//   - câmeras sem papel: as passagens ficam no histórico, mas não mexem na ocupação
//     (ex.: corredor interno, que veria a mesma pessoa várias vezes).
import fs from 'fs';
import path from 'path';
import type { MonitoredEvent } from '@prisma/client';
import { prisma } from './prisma.js';
import { config } from '../config/index.js';

export const SITE_AREA = '__site__';

export type CameraRole = 'site' | 'area' | 'none';

export interface CameraAreaConfig {
  role: CameraRole;
  area?: string;
}

export interface OccupancySetPoint {
  area: string; // SITE_AREA ou nome da área interna
  at: string; // ISO
  value: number;
  reason: string;
  operator?: string | null;
}

export interface AreaConfigFile {
  version: 1;
  cameras: Record<string, CameraAreaConfig>;
  /** Histórico de correções manuais ("há N pessoas agora"). Nunca é apagado. */
  setPoints: OccupancySetPoint[];
}

const EMPTY: AreaConfigFile = { version: 1, cameras: {}, setPoints: [] };

export function areaConfigPath() {
  return path.resolve(config.snapshotsDir, 'occupancy_areas.json');
}

export function loadAreaConfig(file = areaConfigPath()): AreaConfigFile {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      version: 1,
      cameras: raw && typeof raw.cameras === 'object' && raw.cameras ? raw.cameras : {},
      setPoints: Array.isArray(raw?.setPoints) ? raw.setPoints : [],
    };
  } catch {
    return { ...EMPTY, cameras: {}, setPoints: [] };
  }
}

/** Grava de forma atômica (arquivo temporário + rename) para não corromper em queda. */
export function saveAreaConfig(data: AreaConfigFile, file = areaConfigPath()) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export type TimelineItem =
  | { at: Date; kind: 'ENTRY' | 'EXIT' }
  | { at: Date; kind: 'SET'; value: number }
  | { at: Date; kind: 'ADJUST'; delta: number };

export interface OccupancyRun {
  value: number;
  entries: number;
  exits: number;
  /** Saídas contadas com a área já vazia: indicam entrada perdida ou saída a mais. */
  ignoredExits: number;
  peak: number;
  peakAt: Date | null;
  lastSetAt: Date | null;
}

/**
 * Ocupação = inicial + entradas − saídas (+ ajustes), aplicadas em ordem.
 * Nunca fica abaixo de zero em nenhum momento: uma saída com a área vazia é
 * registrada em ignoredExits em vez de "dever" uma pessoa para o resto do dia.
 * Um SET ("agora há N pessoas") redefine o valor a partir daquele instante.
 */
export function runOccupancy(initial: number, items: TimelineItem[], startAt: Date | null = null): OccupancyRun {
  const sorted = [...items].sort((a, b) => a.at.getTime() - b.at.getTime());
  let value = Math.max(0, Math.round(initial));
  let peak = value;
  let peakAt: Date | null = value > 0 ? startAt : null;
  let entries = 0;
  let exits = 0;
  let ignoredExits = 0;
  let lastSetAt: Date | null = null;
  for (const item of sorted) {
    if (item.kind === 'ENTRY') {
      entries += 1;
      value += 1;
    } else if (item.kind === 'EXIT') {
      exits += 1;
      if (value > 0) value -= 1; else ignoredExits += 1;
    } else if (item.kind === 'SET') {
      value = Math.max(0, Math.round(item.value));
      lastSetAt = item.at;
    } else if (item.kind === 'ADJUST') {
      value = Math.max(0, value + Math.round(item.delta));
    }
    if (value > peak) { peak = value; peakAt = item.at; }
  }
  return { value, entries, exits, ignoredExits, peak, peakAt, lastSetAt };
}

export interface AreaOccupancy {
  area: string;
  label: string;
  cameraIds: string[];
  value: number;
  entries: number;
  exits: number;
  ignoredExits: number;
  peak: number;
  peakAt: string | null;
  lastSetAt: string | null;
  /** Câmeras desta área que não estão processando agora (passagens perdidas). */
  offlineCameraIds: string[];
  reliable: boolean;
  warnings: string[];
}

interface CameraRow { id: string; name: string; enabled: boolean; status: string }

export interface OccupancyScope {
  kind: 'day' | 'event';
  startAt: Date;
  eventId: string | null;
  initialSite: number;
}

export function scopeFor(event: MonitoredEvent | null, dayStart: Date): OccupancyScope {
  if (event && event.startedAt) {
    return { kind: 'event', startAt: event.startedAt, eventId: event.id, initialSite: event.initialOccupancy };
  }
  return { kind: 'day', startAt: dayStart, eventId: null, initialSite: 0 };
}

/** Câmeras que somam em cada área, segundo a configuração (sem consultar o banco). */
export function groupCameras(cameras: CameraRow[], cfg: AreaConfigFile) {
  const site: string[] = [];
  const areas = new Map<string, string[]>();
  const unassigned: string[] = [];
  for (const cam of cameras) {
    const entry = cfg.cameras[cam.id];
    if (entry?.role === 'site') site.push(cam.id);
    else if (entry?.role === 'area' && entry.area?.trim()) {
      const name = entry.area.trim();
      areas.set(name, [...(areas.get(name) ?? []), cam.id]);
    } else unassigned.push(cam.id);
  }
  return { site, areas, unassigned };
}

async function passagesFor(cameraIds: string[], scope: OccupancyScope): Promise<TimelineItem[]> {
  if (cameraIds.length === 0) return [];
  const rows = await prisma.accessEvent.findMany({
    where: {
      cameraId: { in: cameraIds },
      timestamp: { gte: scope.startAt },
      ...(scope.eventId ? { eventId: scope.eventId } : {}),
    },
    select: { eventType: true, timestamp: true },
    orderBy: { timestamp: 'asc' },
  });
  return rows.map((r) => ({ at: r.timestamp, kind: r.eventType }));
}

function setPointsFor(area: string, cfg: AreaConfigFile, scope: OccupancyScope): TimelineItem[] {
  return cfg.setPoints
    .filter((p) => p.area === area && new Date(p.at) >= scope.startAt)
    .map((p) => ({ at: new Date(p.at), kind: 'SET' as const, value: p.value }));
}

async function buildArea(
  area: string,
  label: string,
  cameraIds: string[],
  cameras: CameraRow[],
  cfg: AreaConfigFile,
  scope: OccupancyScope,
  initial: number,
  extra: TimelineItem[] = [],
): Promise<AreaOccupancy> {
  const items = [...(await passagesFor(cameraIds, scope)), ...setPointsFor(area, cfg, scope), ...extra];
  const run = runOccupancy(initial, items, scope.startAt);
  const mine = cameras.filter((c) => cameraIds.includes(c.id));
  const offline = mine.filter((c) => c.enabled && c.status !== 'ONLINE').map((c) => c.id);
  const switchedOff = mine.filter((c) => !c.enabled).length;
  const warnings: string[] = [];
  if (offline.length > 0) warnings.push(`${offline.length} câmera(s) desta área sem sinal: passagens não estão sendo contadas.`);
  if (switchedOff > 0) warnings.push(`${switchedOff} câmera(s) desta área desligada(s) na Visão das câmeras.`);
  if (run.ignoredExits > 0) {
    warnings.push(`${run.ignoredExits} saída(s) com a área já vazia${run.lastSetAt ? '' : ' (sem ocupação inicial informada)'}: ajuste a ocupação se o número não bater.`);
  }
  return {
    area,
    label,
    cameraIds,
    value: run.value,
    entries: run.entries,
    exits: run.exits,
    ignoredExits: run.ignoredExits,
    peak: run.peak,
    peakAt: run.peakAt ? run.peakAt.toISOString() : null,
    lastSetAt: run.lastSetAt ? run.lastSetAt.toISOString() : null,
    offlineCameraIds: offline,
    reliable: offline.length === 0,
    warnings,
  };
}

export interface CameraHealth {
  active: number;
  total: number;
  disabled: number;
  problems: { id: string; name: string; status: string }[];
}

export function cameraHealth(cameras: CameraRow[]): CameraHealth {
  const enabled = cameras.filter((c) => c.enabled);
  return {
    active: enabled.filter((c) => c.status === 'ONLINE').length,
    total: enabled.length,
    disabled: cameras.length - enabled.length,
    problems: enabled.filter((c) => c.status !== 'ONLINE').map((c) => ({ id: c.id, name: c.name, status: c.status })),
  };
}

export interface OccupancyReport {
  scope: { kind: 'day' | 'event'; startAt: string; eventId: string | null };
  site: AreaOccupancy & { configured: boolean };
  areas: AreaOccupancy[];
  unassignedCameras: { id: string; name: string }[];
  cameras: { id: string; name: string; enabled: boolean; status: string; role: CameraRole; area: string | null }[];
  cameraHealth: CameraHealth;
}

export async function computeOccupancy(event: MonitoredEvent | null, dayStart: Date): Promise<OccupancyReport> {
  const scope = scopeFor(event, dayStart);
  const cfg = loadAreaConfig();
  const cameras: CameraRow[] = (await prisma.camera.findMany({
    select: { id: true, name: true, enabled: true, status: true },
    orderBy: { name: 'asc' },
  })).map((c) => ({ ...c, status: String(c.status) }));
  const groups = groupCameras(cameras, cfg);

  // Sem nenhum portão definido, mantém o comportamento antigo (todas as câmeras
  // que não são de área interna) e avisa que o número é só indicativo.
  const configured = groups.site.length > 0;
  const siteCameras = configured
    ? groups.site
    : cameras.map((c) => c.id).filter((id) => !cfg.cameras[id] || cfg.cameras[id].role !== 'area');

  const adjustments: TimelineItem[] = scope.eventId
    ? (await prisma.operatorAdjustment.findMany({ where: { eventId: scope.eventId } }))
      .map((a) => ({ at: a.at, kind: 'ADJUST' as const, delta: a.delta }))
    : [];

  const site = await buildArea(SITE_AREA, 'Local inteiro', siteCameras, cameras, cfg, scope, scope.initialSite, adjustments);
  if (!configured) {
    site.reliable = false;
    site.warnings.unshift('Nenhuma câmera marcada como portão do local: somando todas as câmeras, o que conta a mesma pessoa mais de uma vez.');
  }

  const areas: AreaOccupancy[] = [];
  for (const [name, ids] of [...groups.areas.entries()].sort((a, b) => a[0].localeCompare(b[0], 'pt-BR'))) {
    areas.push(await buildArea(name, name, ids, cameras, cfg, scope, 0));
  }

  return {
    scope: { kind: scope.kind, startAt: scope.startAt.toISOString(), eventId: scope.eventId },
    site: { ...site, configured },
    areas,
    unassignedCameras: cameras.filter((c) => groups.unassigned.includes(c.id)).map((c) => ({ id: c.id, name: c.name })),
    cameras: cameras.map((c) => ({
      id: c.id,
      name: c.name,
      enabled: c.enabled,
      status: c.status,
      role: cfg.cameras[c.id]?.role ?? 'none',
      area: cfg.cameras[c.id]?.area ?? null,
    })),
    cameraHealth: cameraHealth(cameras),
  };
}
