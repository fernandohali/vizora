// Cálculos de dia/hora no fuso do evento sem depender do fuso do servidor
// (o container roda em UTC; "hoje" precisa ser o dia local do evento).

export const DEFAULT_TIMEZONE = process.env.EVENT_TIMEZONE || 'America/Bahia';

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function zonedParts(date: Date, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** Diferença (ms) entre o relógio local do fuso e UTC naquele instante. */
export function timezoneOffsetMs(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Instante UTC da meia-noite local (no fuso tz) do dia que contém `date`. */
export function startOfLocalDay(date: Date, tz: string): Date {
  const p = zonedParts(date, tz);
  const guess = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  // Ajusta pelo offset do próprio instante da meia-noite (cobre mudanças de horário).
  const first = guess - timezoneOffsetMs(new Date(guess), tz);
  return new Date(guess - timezoneOffsetMs(new Date(first), tz));
}

/** Data local AAAA-MM-DD no fuso tz. */
export function localDateKey(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
