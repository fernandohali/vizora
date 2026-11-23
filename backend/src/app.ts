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
import { authRouter } from './routes/auth.js';
import { biometricsRouter } from './routes/biometrics.js';

export const app = express();

app.use(cors({ origin: config.corsOrigins, credentials: true }));
app.use(express.json({ limit: '5mb' }));

// Protege diretório biométrico sensível contra exposição pública sem controle de acesso.
app.use('/snapshots/biometric_protected', (_req, res) => {
  return res.status(403).json({ error: 'Acesso biométrico protegido. Utilize a rota autenticada.' });
});

// Servir os snapshots operacionais gravados pela IA
const snapshotsAbsolutePath = path.resolve(config.snapshotsDir);
app.use('/snapshots', express.static(snapshotsAbsolutePath));

// Rotas da API
app.use('/api/auth', authRouter);
app.use('/api/biometrics', biometricsRouter);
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
