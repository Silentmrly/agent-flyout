import fs from 'node:fs';
import path from 'node:path';
import type { QuotaWindow } from '../../../shared/domain';
import { DAY, HOUR, MINUTE } from '../../../shared/time';
import { httpsRequest } from '../../net/proxy';
import { percent, RateLimitedError, type QuotaProvider } from './types';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** The login Claude Code keeps on this machine. Read only: refreshing it is Claude Code's job. */
export function readLocalLogin(homeDir: string, nowMs: number): { token: string | null; plan: string | null; expired: boolean } {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude', '.credentials.json'), 'utf8'));
    const oauth = raw?.claudeAiOauth ?? raw;
    const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken.trim() : '';
    const expired = Number.isFinite(oauth?.expiresAt) && oauth.expiresAt > 0 && oauth.expiresAt <= nowMs;
    const plan = typeof oauth?.subscriptionType === 'string' ? oauth.subscriptionType : null;
    return { token: token || null, plan, expired };
  } catch {
    return { token: null, plan: null, expired: false };
  }
}

const WINDOWS: Array<{ field: string; id: string; label: string; minutes: number; advisory?: boolean }> = [
  { field: 'five_hour', id: 'claude-5h', label: '5小时', minutes: 300 },
  { field: 'seven_day', id: 'claude-7d', label: '7天', minutes: 10080 },
  { field: 'seven_day_opus', id: 'claude-7d-opus', label: '7天 · Opus', minutes: 10080, advisory: true },
  { field: 'seven_day_sonnet', id: 'claude-7d-sonnet', label: '7天 · Sonnet', minutes: 10080, advisory: true }
];

export function parseClaudeUsage(data: Record<string, unknown>): QuotaWindow[] {
  return WINDOWS.flatMap(({ field, id, label, minutes, advisory }) => {
    const w = data[field] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    if (typeof w?.utilization !== 'number') return [];
    const resets = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
    return [
      {
        id,
        label,
        windowMinutes: minutes,
        remainingPercent: percent(100 - w.utilization),
        resetsAtMs: Number.isFinite(resets) ? resets : null,
        ...(advisory ? { advisory } : {})
      }
    ];
  });
}

export const claudeProvider: QuotaProvider = {
  agent: 'claude',
  activeEveryMs: 2 * MINUTE,
  idleEveryMs: 15 * MINUTE,

  async read({ homeDir, nowMs, claudeToken }) {
    const login = readLocalLogin(homeDir, nowMs);
    const token = claudeToken ?? (login.expired ? null : login.token);
    if (!token) {
      if (login.expired) throw new Error('本机登录已过期，打开一次 Claude Code 就会自动续上');
      return null;
    }
    const res = await httpsRequest(USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', Accept: 'application/json' },
      timeoutMs: 8000
    });
    if (res.status === 429) throw new RateLimitedError(Number(res.headers['retry-after'] ?? 300) * 1000 || 5 * MINUTE);
    if (res.status === 401 || res.status === 403) throw new Error('登录令牌无效或没有查询权限');
    if (res.status !== 200) throw new Error(`用量接口返回 ${res.status}`);
    const windows = parseClaudeUsage(JSON.parse(res.body));
    if (windows.length === 0) throw new Error('用量接口没有返回额度窗口');
    return { source: 'official', atMs: nowMs, planLabel: login.plan ? `Claude ${login.plan}` : null, windows };
  },

  /** No login: weigh local usage against the budgets from the settings. */
  fallback({ nowMs, settings, ledger }) {
    const window = (id: string, label: string, minutes: number, budget: number): QuotaWindow => {
      const { tokens, oldestMs } = ledger.weighted('claude', nowMs - minutes * MINUTE);
      return {
        id,
        label,
        windowMinutes: minutes,
        remainingPercent: percent(100 - (tokens / budget) * 100),
        resetsAtMs: oldestMs === null ? null : oldestMs + minutes * MINUTE
      };
    };
    return {
      source: 'estimate',
      atMs: nowMs,
      planLabel: null,
      windows: [
        window('claude-5h-est', '5小时', (5 * HOUR) / MINUTE, settings.claude5hBudgetTokens),
        window('claude-7d-est', '7天', (7 * DAY) / MINUTE, settings.claude7dBudgetTokens)
      ]
    };
  }
};
