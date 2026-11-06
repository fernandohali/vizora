import { Router } from 'express';
import { prisma } from '../services/prisma.js';

export const statsRouter = Router();

statsRouter.get('/realtime', async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [entriesCount, exitsCount, onlineCameras, totalCameras, uniqueGroups] = await Promise.all([
      prisma.accessEvent.count({
        where: { eventType: 'ENTRY', timestamp: { gte: today } },
      }),
      prisma.accessEvent.count({
        where: { eventType: 'EXIT', timestamp: { gte: today } },
      }),
      prisma.camera.count({
        where: { status: 'ONLINE', enabled: true },
      }),
      prisma.camera.count({
        where: { enabled: true },
      }),
      prisma.accessEvent.groupBy({
        by: ['globalId'],
        where: { timestamp: { gte: today }, globalId: { not: null } },
      }),
    ]);

    const estimatedOccupancy = Math.max(0, entriesCount - exitsCount);

    return res.json({
      totalEntries: entriesCount,
      totalExits: exitsCount,
      uniquePeople: uniqueGroups.length,
      estimatedOccupancy,
      onlineCameras,
      totalCameras,
      lastUpdated: new Date().toISOString(),
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});
