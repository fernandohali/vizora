import { config } from '../config/index.js';

/**
 * Avisos ao serviço de IA. São "melhor esforço": se a IA estiver fora, ela
 * relê a configuração do backend ao iniciar cada câmera, então nada se perde.
 */
async function call(method: string, path: string, body?: unknown): Promise<boolean> {
  if (process.env.AI_NOTIFY_DISABLED === '1') return false;
  try {
    const response = await fetch(`${config.aiServiceUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function notifyLineConfig(cameraId: string, line: unknown) {
  return call('PUT', `/portal/${encodeURIComponent(cameraId)}/line-config`, line);
}

export function notifyEventChanged(eventId: string | null) {
  return call('POST', '/monitoring/event-changed', { eventId });
}
