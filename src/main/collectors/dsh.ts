import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentQuotaSnapshot, DailyTokenStat, QuotaWindow } from '../../shared/types';
import { computeBottleneckPercent, formatLocalDateKey, getLastNDaysKeys } from '../../shared/pricing';

export function collectDshSnapshot(options: {
  homeDir?: string;
  ceilingCny?: number;
  enabled?: boolean;
  nowMs?: number;
} = {}): AgentQuotaSnapshot {
  const nowMs = options.nowMs ?? Date.now();
  const homeDir = options.homeDir || os.homedir();
  const ceilingCny = Math.max(1, options.ceilingCny ?? 50);
  const usageFile = path.join(homeDir, '.dsh', '.dshw-usage.json');

  const dayKeys = getLastNDaysKeys(7, nowMs);
  const dayMap = new Map<string, DailyTokenStat>();
  for (const k of dayKeys) {
    dayMap.set(k, {
      date: k,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costCny: 0
    });
  }

  let windows: QuotaWindow[] = [];
  let balanceCny: number | undefined;
  let dataSource: AgentQuotaSnapshot['dataSource'] = 'unavailable';
  let error: string | undefined;

  try {
    if (!fs.existsSync(usageFile)) {
      error = '未检测到 ~/.dsh/.dshw-usage.json';
    } else {
      const raw = JSON.parse(fs.readFileSync(usageFile, 'utf8')) as Record<string, unknown>;
      const balance = Number(raw.lastBalance);
      if (Number.isFinite(balance)) {
        balanceCny = Math.round(balance * 100) / 100;
        const remainingPct = Math.max(0, Math.min(100, Math.round((balance / ceilingCny) * 1000) / 10));
        windows = [
          {
            id: 'dsh-balance',
            label: `余额 ¥${balanceCny.toFixed(2)}`,
            windowMinutes: null,
            remainingPercent: remainingPct,
            usedPercent: Math.round((100 - remainingPct) * 10) / 10,
            resetsAtMs: null,
            source: 'local_estimate',
            detail: `参考上限 ¥${ceilingCny}`
          }
        ];
        dataSource = 'local_estimate';
      }

      const history = (raw.history || {}) as Record<string, number>;
      for (const [day, val] of Object.entries(history)) {
        const b = dayMap.get(day);
        if (b && Number.isFinite(Number(val))) {
          b.costCny = Number(val);
          b.costUsd = Math.round((Number(val) / 7.2) * 10000) / 10000;
        }
      }

      const events = Array.isArray(raw.events) ? raw.events : [];
      for (const ev of events) {
        const e = ev as Record<string, unknown>;
        const day = typeof e.day === 'string' ? e.day : formatLocalDateKey(Number(e.ts || nowMs));
        const b = dayMap.get(day);
        if (!b) continue;
        const tokens = Number(e.tokens || 0);
        if (tokens > 0) {
          b.inputTokens += tokens;
          b.totalTokens += tokens;
        }
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const dailyStats = dayKeys.map(k => dayMap.get(k)!);
  const todayStats = dailyStats[dailyStats.length - 1];

  return {
    agent: 'dsh',
    displayName: 'DSH',
    enabled: Boolean(options.enabled),
    planLabel: balanceCny !== undefined ? `¥${balanceCny.toFixed(2)}` : 'DeepSeek',
    bottleneckPercent: computeBottleneckPercent(windows),
    windows,
    activityState: 'idle',
    lastUpdatedMs: nowMs,
    dataSource,
    error,
    todayStats,
    sevenDayStats: dailyStats,
    sevenDayTotalTokens: dailyStats.reduce((a, b) => a + b.totalTokens, 0),
    sevenDayTotalCostUsd: Math.round(dailyStats.reduce((a, b) => a + b.costUsd, 0) * 10000) / 10000,
    balanceCny,
    balanceCeilingCny: ceilingCny
  };
}
