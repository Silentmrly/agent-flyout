import fs from 'node:fs';
import path from 'node:path';
import type { LiveSession, QuotaWindow } from '../../../shared/domain';
import { MINUTE } from '../../../shared/time';
import { httpsRequest } from '../../net/proxy';
import { percent, type QuotaProvider } from './types';

type Json = Record<string, unknown>;

export interface DaemonHub {
  pid: number;
  origin: string;
  csrfToken: string;
  mtimeMs: number;
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Antigravity advertises its local daemon in hub_*.json files; dead ones are left behind. */
export function discoverDaemons(homeDir: string): DaemonHub[] {
  const dir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(n => /^hub_.*\.json$/i.test(n));
  } catch {
    return [];
  }
  const hubs: DaemonHub[] = [];
  for (const name of names) {
    try {
      const file = path.join(dir, name);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Json;
      const pid = Number(raw.pid);
      const csrfToken = typeof raw.csrfToken === 'string' ? raw.csrfToken.trim() : '';
      const https = Number(raw.httpsPort);
      const http = Number(raw.httpPort);
      const origin = https > 0 ? `https://127.0.0.1:${https}` : http > 0 ? `http://127.0.0.1:${http}` : null;
      if (csrfToken && origin && isAlive(pid)) hubs.push({ pid, origin, csrfToken, mtimeMs: fs.statSync(file).mtimeMs });
    } catch {
      // half-written or foreign file
    }
  }
  return hubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export async function callDaemon(hub: DaemonHub, service: string, method: string, body: Json = {}): Promise<Json> {
  const res = await httpsRequest(`${hub.origin}/${service}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': hub.csrfToken,
      'x-codeium-csrf-token': hub.csrfToken
    },
    body: JSON.stringify(body),
    timeoutMs: 8000,
    // The daemon signs its own certificate. Only ever relaxed for loopback.
    allowSelfSigned: true
  });
  if (res.status !== 200) throw new Error(`Antigravity 返回 ${res.status}：${res.body.slice(0, 150)}`);
  return JSON.parse(res.body);
}

const LANGUAGE = 'exa.language_server_pb.LanguageServerService';
const CONVERSATION = 'product.v1.ConversationService';

export async function startConversation(hub: DaemonHub, prompt: string): Promise<string> {
  const res = await callDaemon(hub, CONVERSATION, 'CreateConversation', {
    title: 'Agent Flyout 任务',
    model: 'flash',
    tags: ['agent-flyout'],
    prompt: [{ text: prompt }]
  });
  const c = res.conversation as Json | undefined;
  return String(c?.conversationId ?? c?.id ?? '');
}

export function inferWindowMinutes(raw: string): number | null {
  const up = raw.trim().toUpperCase();
  if (/5_HOUR|FIVE_HOUR|(^|[^0-9])5H($|[^A-Z])/.test(up)) return 300;
  if (/WEEK|7_DAY|(^|[^0-9])7D($|[^A-Z])/.test(up)) return 10080;
  if (/DAY|24_HOUR|(^|[^0-9])24H($|[^A-Z])/.test(up)) return 1440;
  return null;
}

const MINUTES_LABEL: Record<number, string> = { 300: '5小时', 10080: '7天', 1440: '24小时' };

function resetTime(raw: unknown): number | null {
  if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000;
  const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function parseAntigravityQuota(
  summary: Json | null,
  user: Json | null
): { planLabel: string | null; windows: QuotaWindow[] } {
  const windows: QuotaWindow[] = [];
  const groups = ((summary?.response as Json | undefined) ?? summary ?? {}).groups;
  for (const [i, g] of (Array.isArray(groups) ? (groups as Json[]) : []).entries()) {
    const pool = String(g.displayName || g.name || g.groupId || `模型池 ${i + 1}`).trim();
    for (const [j, b] of (Array.isArray(g.buckets) ? (g.buckets as Json[]) : []).entries()) {
      const left = finite(b.remainingFraction)
        ? b.remainingFraction * 100
        : finite(b.remainingPercent)
          ? b.remainingPercent
          : b.disabled
            ? 0
            : null;
      if (left === null) continue;
      const rawWindow = String(b.window || b.bucketId || '');
      const minutes = inferWindowMinutes(rawWindow);
      windows.push({
        id: `agy-${g.groupId ?? i}-${b.bucketId ?? b.window ?? j}`,
        label: minutes ? MINUTES_LABEL[minutes] : rawWindow || '额度',
        windowMinutes: minutes,
        remainingPercent: percent(left),
        resetsAtMs: resetTime(b.resetTime ?? b.reset_time),
        pool
      });
    }
  }

  const root = ((user?.userStatus as Json | undefined) ?? user ?? {}) as Json;
  if (windows.length === 0) {
    // Older daemons only report a fraction per model.
    const configs = (root.cascadeModelConfigData as Json | undefined)?.clientModelConfigs;
    const seen = new Set<string>();
    for (const c of Array.isArray(configs) ? (configs as Json[]) : []) {
      const quota = c.quotaInfo as Json | undefined;
      const model = String(c.label || c.modelOrAlias || '')
        .replace(/\s*\((Low|Medium|High|XHigh|Fast|Thinking)\)\s*$/i, '')
        .trim();
      if (!model || seen.has(model) || !finite(quota?.remainingFraction)) continue;
      seen.add(model);
      windows.push({
        id: `agy-model-${model}`,
        label: '额度',
        windowMinutes: null,
        remainingPercent: percent(quota.remainingFraction * 100),
        resetsAtMs: resetTime(quota.resetTime),
        pool: model
      });
    }
  }
  windows.sort((a, b) => a.remainingPercent - b.remainingPercent);
  const plan = ((root.planStatus as Json | undefined)?.planInfo as Json | undefined)?.planName;
  return { planLabel: typeof plan === 'string' && plan.trim() ? plan.trim() : null, windows };
}

function parseConversations(raw: Json | null, nowMs: number): LiveSession[] {
  const list = Array.isArray(raw?.conversations) ? (raw.conversations as Json[]) : [];
  return list.slice(0, 6).flatMap(c => {
    const id = String(c.conversationId ?? c.id ?? '');
    if (!id) return [];
    const state = (c.state ?? {}) as Json;
    return [
      {
        id,
        agent: 'antigravity' as const,
        title: String(c.title || state.summary || 'Antigravity 会话'),
        workspacePath: typeof c.workspacePath === 'string' && c.workspacePath ? c.workspacePath : null,
        status: state.running ? ('running' as const) : ('idle' as const),
        updatedAtMs: (typeof c.updatedAt === 'string' && Date.parse(c.updatedAt)) || nowMs,
        origin: 'daemon' as const
      }
    ];
  });
}

export const antigravityProvider: QuotaProvider = {
  agent: 'antigravity',
  activeEveryMs: 2 * MINUTE,
  idleEveryMs: 10 * MINUTE,
  async read({ homeDir, nowMs }) {
    const [hub] = discoverDaemons(homeDir);
    if (!hub) throw new Error('Antigravity 没有在运行');
    const [user, quota, talks] = (
      await Promise.allSettled([
        callDaemon(hub, LANGUAGE, 'GetUserStatus'),
        callDaemon(hub, LANGUAGE, 'RetrieveUserQuotaSummary'),
        callDaemon(hub, CONVERSATION, 'ListConversations', { pageSize: 10, includeArchived: false })
      ])
    ).map(r => (r.status === 'fulfilled' ? r.value : null));
    const parsed = parseAntigravityQuota(quota, user);
    if (parsed.windows.length === 0) throw new Error('Antigravity 暂时没有返回额度');
    const sessions = parseConversations(talks, nowMs);
    return {
      source: 'official',
      atMs: nowMs,
      ...parsed,
      sessions,
      workspaces: sessions.flatMap(s => (s.workspacePath ? [s.workspacePath] : []))
    };
  }
};
