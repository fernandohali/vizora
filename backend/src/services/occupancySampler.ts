import { getActiveEvent, sampleOccupancy } from './monitoring.js';

/** Amostra periódica da ocupação do evento ativo (1 linha por minuto, idempotente). */
export function startOccupancySampler(intervalSeconds = Number(process.env.OCCUPANCY_SAMPLE_SECONDS ?? '60')) {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return null;
  const tick = async () => {
    try {
      const event = await getActiveEvent();
      if (event) await sampleOccupancy(event);
    } catch (error) {
      console.warn('[UEFlux IA Backend] Falha ao amostrar ocupação:', error);
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalSeconds * 1000);
  timer.unref();
  return timer;
}
