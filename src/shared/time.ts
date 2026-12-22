export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Local midnight `daysAgo` calendar days back. DST-safe: steps the calendar, not milliseconds. */
export function localDayStart(nowMs: number, daysAgo = 0): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d.getTime();
}

export function lastDateKeys(days: number, nowMs: number): string[] {
  return Array.from({ length: days }, (_, i) => localDateKey(localDayStart(nowMs, days - 1 - i)));
}
