import express from 'express';
import cors from 'cors';
import path from 'path';
import { config } from './config/index.js';
import { eventsRouter } from './routes/events.js';
import { camerasRouter } from './routes/cameras.js';
import { statsRouter } from './routes/stats.js';
import { monitoredEventsRouter } from './routes/monitoredEvents.js';
import { countingLinesRouter } from './routes/countingLines.js';
import { occupancyRouter } from './routes/occupancy.js';
import { reportsRouter } from './routes/reports.js';

export const app = express();

app.use(cors({ origin: config.corsOrigins, credentials: true }));
app.use(express.json());

// Servir os snapshots gravados pela IA
const snapshotsAbsolutePath = path.resolve(config.snapshotsDir);
app.use('/snapshots', express.static(snapshotsAbsolutePath));

// Rotas da API
app.use('/api/events', eventsRouter);
app.use('/api/cameras', camerasRouter);
app.use('/api/stats', statsRouter);
app.use('/api/monitored-events', monitoredEventsRouter);
app.use('/api/counting-lines', countingLinesRouter);
app.use('/api/occupancy', occupancyRouter);
app.use('/api/reports', reportsRouter);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'UEFlux IA Backend Gateway' });
});
