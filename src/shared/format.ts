import { DAY, HOUR, MINUTE } from './time';

/** 2小时40分 / 3天4小时 / 12分 */
export function formatDuration(ms: number): string {
  const min = Math.max(0, Math.round(ms / MINUTE));
  if (min < 1) return '不到1分';
  if (min < 60) return `${min}分`;
  const days = Math.floor(min / 1440);
  const hours = Math.floor((min % 1440) / 60);
  const rest = min % 60;
  if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
  return rest > 0 ? `${hours}小时${rest}分` : `${hours}小时`;
}

/** Strip-sized: 2h40 / 3d4h / 12m */
export function formatDurationShort(ms: number): string {
  const min = Math.max(0, Math.round(ms / MINUTE));
  if (min < 60) return `${min}m`;
  const days = Math.floor(min / 1440);
  const hours = Math.floor((min % 1440) / 60);
  const rest = min % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  return rest > 0 ? `${hours}h${String(rest).padStart(2, '0')}` : `${hours}h`;
}

/** 14:05 / 明天 09:00 / 周五 14:00 / 1月3日 */
export function formatClock(ms: number, nowMs: number): string {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const a = new Date(nowMs);
  a.setHours(0, 0, 0, 0);
  const b = new Date(ms);
  b.setHours(0, 0, 0, 0);
  const diff = Math.round((b.getTime() - a.getTime()) / DAY);
  if (diff === 0) return hm;
  if (diff === 1) return `明天 ${hm}`;
  if (diff === -1) return `昨天 ${hm}`;
  if (diff > 1 && diff < 7) return `周${'日一二三四五六'[d.getDay()]} ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

export function formatAgo(ms: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - ms);
  if (diff < 45_000) return '刚刚';
  if (diff < HOUR) return `${Math.round(diff / MINUTE)}分钟前`;
  if (diff < DAY) return `${Math.round(diff / HOUR)}小时前`;
  return formatClock(ms, nowMs);
}

export function formatTokens(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(n >= 1e9 ? 1 : 2)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(n >= 1e6 ? 0 : 1)}万`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  if (n >= 1000) return `$${Math.round(n).toLocaleString('en-US')}`;
  return `$${n.toFixed(2)}`;
}

/** compact keeps the strip narrow: ¥6.12 / ¥12.5 / ¥128 / ¥1.2k / ¥1.2万 */
export function formatCny(value: number, compact = false): string {
  const v = Math.max(0, value);
  if (!compact) {
    return `¥${v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (v >= 10_000) return `¥${(v / 10_000).toFixed(v >= 100_000 ? 0 : 1)}万`;
  if (v >= 1_000) return `¥${(v / 1_000).toFixed(1)}k`;
  if (v >= 100 || Number.isInteger(v)) return `¥${Math.round(v)}`;
  return `¥${v.toFixed(v >= 10 ? 1 : 2)}`;
}

export function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}
