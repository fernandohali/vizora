import { Router } from 'express';
import { prisma } from '../services/prisma.js';
import { computeCoverage, computeTotals, getActiveEvent } from '../services/monitoring.js';
import { DEFAULT_TIMEZONE, startOfLocalDay } from '../services/timezone.js';
import { computeOccupancy } from '../services/occupancy.js';

export const statsRouter = Router();

// Indicadores do painel. Com evento em andamento, tudo é do evento; sem
// evento, mostra o dia local (fuso do evento/servidor configurado), nunca UTC.
statsRouter.get('/realtime', async (req, res) => {
  try {
    const requestedId = typeof req.query.eventId === 'string' ? req.query.eventId : null;
    const event = requestedId
      ? await prisma.monitoredEvent.findUnique({ where: { id: requestedId } })
      : await getActiveEvent();
    if (requestedId && !event) return res.status(404).json({ error: 'Evento não encontrado' });

    const coverage = await computeCoverage(event && event.status === 'ACTIVE' ? event : null);

    if (event) {
      const totals = await computeTotals(event);
      const dayStart = startOfLocalDay(new Date(), event.timezone);
      const [entriesToday, exitsToday, areaOccupancy] = await Promise.all([
        prisma.accessEvent.count({ where: { eventId: event.id, eventType: 'ENTRY', timestamp: { gte: dayStart } } }),
        prisma.accessEvent.count({ where: { eventId: event.id, eventType: 'EXIT', timestamp: { gte: dayStart } } }),
        computeOccupancy(event.status === 'ACTIVE' ? event : null, dayStart),
      ]);
      return res.json({
        scope: 'event',
        event: { id: event.id, name: event.name, status: event.status, timezone: event.timezone, startedAt: event.startedAt, closedAt: event.closedAt },
        // Campos antigos mantidos para o painel atual
        totalEntries: totals.entries,
        totalExits: totals.exits,
        uniquePeople: totals.distinctPeopleWithPassage,
        estimatedOccupancy: totals.estimatedOccupancy,
        onlineCameras: coverage.activeCameras,
        totalCameras: coverage.totalCameras,
        // Campos novos
        entriesToday,
        exitsToday,
        initialOccupancy: event.initialOccupancy,
        adjustments: totals.adjustments,
        occupancy: {
          value: totals.estimatedOccupancy,
          kind: 'estimate',
          reliable: coverage.exitCoverage && coverage.offlinePortals.length === 0,
          formula: 'ocupação inicial + entradas - saídas + ajustes',
        },
        coverage,
        // Ocupação por área (portões do local, salas), refeita do banco a cada consulta.
        areaOccupancy,
        lastUpdated: new Date().toISOString(),
      });
    }

    const timezone = DEFAULT_TIMEZONE;
    const dayStart = startOfLocalDay(new Date(), timezone);
    const [entries, exits, uniqueGroups, areaOccupancy] = await Promise.all([
      prisma.accessEvent.count({ where: { eventType: 'ENTRY', timestamp: { gte: dayStart } } }),
      prisma.accessEvent.count({ where: { eventType: 'EXIT', timestamp: { gte: dayStart } } }),
      prisma.accessEvent.groupBy({ by: ['globalId'], where: { timestamp: { gte: dayStart }, globalId: { not: null } } }),
      computeOccupancy(null, dayStart),
    ]);
    const estimate = Math.max(0, entries - exits);
    return res.json({
      scope: 'day',
      event: null,
      timezone,
      dayStart: dayStart.toISOString(),
      totalEntries: entries,
      totalExits: exits,
      uniquePeople: uniqueGroups.length,
      estimatedOccupancy: estimate,
      onlineCameras: coverage.activeCameras,
      totalCameras: coverage.totalCameras,
      entriesToday: entries,
      exitsToday: exits,
      occupancy: {
        value: estimate,
        kind: 'estimate',
        reliable: false,
        formula: 'entradas - saídas do dia (sem evento em andamento, sem ocupação inicial)',
      },
      coverage,
      areaOccupancy,
      lastUpdated: new Date().toISOString(),
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});
