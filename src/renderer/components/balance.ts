import type { AgentQuotaSnapshot } from '../../shared/types';

/** Agents whose quota is a prepaid balance (shown as ¥ remaining) rather than a percentage window. */
export function isBalanceAgent(snap: AgentQuotaSnapshot): boolean {
  return snap.agent === 'dsh';
}

/**
 * Format a CNY amount.
 * compact (capsule): keeps the text short so the pill stays narrow — ¥6.12 / ¥12.5 / ¥128 / ¥1.2k.
 * full (panel): always two decimals with thousands separators — ¥1,234.50.
 */
export function formatCny(value: number, compact = false): string {
  const v = Math.max(0, value);
  if (!compact) {
    return `¥${v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (Number.isInteger(v) && v < 1_000) return `¥${v}`;
  if (v >= 10_000) return `¥${(v / 10_000).toFixed(v >= 100_000 ? 0 : 1)}万`;
  if (v >= 1_000) return `¥${(v / 1_000).toFixed(1)}k`;
  if (v >= 100) return `¥${Math.round(v)}`;
  if (v >= 10) return `¥${v.toFixed(1)}`;
  return `¥${v.toFixed(2)}`;
}
