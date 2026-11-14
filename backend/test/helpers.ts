// Infra de teste: sobe a API numa porta livre contra um banco de TESTE.
// Recusa rodar se DATABASE_URL não apontar para um banco com "_test" no nome,
// para nunca apagar dados reais.
import type { AddressInfo } from 'net';
import type { Server } from 'http';
// Os imports não tocam no banco; a conexão só abre na primeira consulta,
// depois da verificação abaixo.
import { app } from '../src/app.js';
import { prisma } from '../src/services/prisma.js';

const url = process.env.DATABASE_URL ?? '';
if (!/\/[A-Za-z0-9_]*_test(\?|$)/.test(url)) {
  throw new Error(`Testes recusados: DATABASE_URL precisa apontar para um banco *_test (atual: ${url.replace(/:[^:@/]+@/, ':***@')})`);
}
if (process.env.AI_NOTIFY_DISABLED !== '1') {
  throw new Error('Rode os testes com AI_NOTIFY_DISABLED=1 (não avisar a IA de produção)');
}

export { prisma };

export async function startServer(): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export async function resetDatabase() {
  await prisma.$executeRawUnsafe(`TRUNCATE biometric_audit_logs, identity_verifications, face_samples,
    person_records, biometric_policies, users,
    access_events, occupancy_samples, operator_adjustments,
    camera_status_logs, counting_lines, monitored_event_cameras, monitored_events, daily_aggregates, cameras
    RESTART IDENTITY CASCADE`);
  await prisma.camera.createMany({
    data: [
      { id: 'cam-a', name: 'Portão A', location: 'Entrada principal', rtspUrl: '', enabled: true, status: 'ONLINE' },
      { id: 'cam-b', name: 'Portão B', location: 'Saída lateral', rtspUrl: '', enabled: true, status: 'ONLINE' },
    ],
  });
}

export async function api(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: response.status, body: json };
}

export const ENTRY_LINE = [[0.408, 0.78], [0.569, 0.78]];
export const CONFIRM_LINE = [[0.43, 0.70], [0.54, 0.70]];

let counter = 0;
export function uid(prefix = 'p') {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter.toString().padStart(6, '0')}`;
}
