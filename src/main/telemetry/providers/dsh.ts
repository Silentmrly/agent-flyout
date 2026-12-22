import fs from 'node:fs';
import path from 'node:path';
import { formatCny } from '../../../shared/format';
import { DAY, MINUTE, localDateKey } from '../../../shared/time';
import type { UsageRecord } from '../ledger';
import { percent, type QuotaProvider } from './types';

const CNY_PER_USD = 7.2;

export function dshUsageFile(homeDir: string): string {
  return path.join(homeDir, '.dsh', '.dshw-usage.json');
}

export const dshProvider: QuotaProvider = {
  agent: 'dsh',
  activeEveryMs: MINUTE,
  idleEveryMs: 10 * MINUTE,
  async read({ homeDir, nowMs, settings }) {
    const file = dshUsageFile(homeDir);
    if (!fs.existsSync(file)) throw new Error('没有找到 ~/.dsh/.dshw-usage.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      lastBalance?: unknown;
      history?: Record<string, unknown>;
      events?: Array<{ day?: unknown; ts?: unknown; tokens?: unknown }>;
    };
    const cny = Number(raw.lastBalance ?? NaN);
    if (!Number.isFinite(cny)) throw new Error('DSH 用量文件里没有余额');

    const tokens = new Map<string, number>();
    for (const e of Array.isArray(raw.events) ? raw.events : []) {
      const day = typeof e.day === 'string' ? e.day : localDateKey(Number(e.ts ?? nowMs));
      tokens.set(day, (tokens.get(day) ?? 0) + (Number(e.tokens) || 0));
    }
    const usage: UsageRecord[] = [];
    for (const day of new Set([...Object.keys(raw.history ?? {}), ...tokens.keys()])) {
      const atMs = Date.parse(`${day}T12:00:00`);
      // Only days the ledger can still de-duplicate; older ones were recorded when they were recent.
      if (!Number.isFinite(atMs) || atMs < nowMs - 10 * DAY) continue;
      usage.push({
        key: `day:${day}`,
        atMs,
        model: 'deepseek',
        project: '',
        input: tokens.get(day) ?? 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        cost: (Number(raw.history?.[day]) || 0) / CNY_PER_USD
      });
    }

    return {
      source: 'official',
      atMs: nowMs,
      planLabel: null,
      balance: { cny, ceilingCny: settings.dshCeilingCny },
      windows: [
        {
          id: 'dsh-balance',
          label: `余额 ${formatCny(cny)}`,
          windowMinutes: null,
          remainingPercent: percent((cny / settings.dshCeilingCny) * 100),
          resetsAtMs: null
        }
      ],
      usage
    };
  }
};
