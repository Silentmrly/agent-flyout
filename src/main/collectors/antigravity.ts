import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ActiveSessionInfo, AgentQuotaSnapshot, DailyTokenStat, QuotaWindow } from '../../shared/types';
import { computeBottleneckPercent, estimateTokenCostUsd, formatLocalDateKey, getLastNDaysKeys } from '../../shared/pricing';
import { proxiedHttpsRequest } from '../net/proxy';

export interface DaemonHubRecord {
  pid: number;
  origin: string;
  csrfToken: string;
  mtimeMs: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function discoverLiveDaemonHubs(homeDir = os.homedir()): DaemonHubRecord[] {
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const out: DaemonHubRecord[] = [];
  let files: string[];
  try {
    files = fs.readdirSync(daemonDir);
  } catch {
    return out;
  }

  for (const name of files) {
    if (!/^hub_.*\.json$/i.test(name)) continue;
    const filePath = path.join(daemonDir, name);
    try {
      const st = fs.statSync(filePath);
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const pid = Number(raw?.pid);
      const csrfToken = typeof raw?.csrfToken === 'string' ? raw.csrfToken.trim() : '';
      if (!csrfToken || !isPidAlive(pid)) continue;
      const httpsPort = Number(raw?.httpsPort);
      const httpPort = Number(raw?.httpPort);
      const origin =
        Number.isInteger(httpsPort) && httpsPort > 0
          ? `https://127.0.0.1:${httpsPort}`
          : Number.isInteger(httpPort) && httpPort > 0
            ? `http://127.0.0.1:${httpPort}`
            : null;
      if (!origin) continue;
      out.push({ pid, origin, csrfToken, mtimeMs: st.mtimeMs });
    } catch {
      // ignore
    }
  }

  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

async function callLanguageServer(hub: DaemonHubRecord, method: string, body: Record<string, unknown> = {}) {
  const res = await proxiedHttpsRequest(`${hub.origin}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-codeium-csrf-token': hub.csrfToken
    },
    body: JSON.stringify(body),
    timeoutMs: 6000,
    rejectUnauthorized: false
  });
  if (res.statusCode !== 200) {
    throw new Error(`HTTP ${res.statusCode}`);
  }
  return JSON.parse(res.body);
}

export async function callConversationService(
  hub: DaemonHubRecord,
  method: string,
  body: Record<string, unknown> = {}
) {
  const res = await proxiedHttpsRequest(`${hub.origin}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': hub.csrfToken,
      'x-codeium-csrf-token': hub.csrfToken
    },
    body: JSON.stringify(body),
    timeoutMs: 8000,
    rejectUnauthorized: false
  });
  if (res.statusCode !== 200) {
    throw new Error(`ConversationService HTTP ${res.statusCode}: ${res.body.slice(0, 150)}`);
  }
  return JSON.parse(res.body);
}

function parseResetMs(raw: unknown): number | null {
  if (!raw) return null;
  if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function formatBucketWindowLabel(raw: string): string {
  const up = raw.trim().toUpperCase();
  if (!up) return '';
  if (up.includes('5_HOUR') || up.includes('FIVE_HOUR') || up === '5H') return '5h';
  if (up.includes('WEEK') || up.includes('7_DAY') || up === '7D') return '7天';
  if (up.includes('DAY') || up === '24H') return '24h';
  return raw.trim();
}

export function inferBucketWindowMinutes(raw: string): number | null {
  const up = raw.trim().toUpperCase();
  if (!up) return null;
  if (up.includes('5_HOUR') || up.includes('FIVE_HOUR') || /(^|[^0-9])5H($|[^A-Z])/.test(up)) return 300;
  if (up.includes('WEEK') || up.includes('7_DAY') || /(^|[^0-9])7D($|[^A-Z])/.test(up)) return 10080;
  if (up.includes('DAY') || up.includes('24_HOUR') || /(^|[^0-9])24H($|[^A-Z])/.test(up)) return 1440;
  return null;
}

export function parseAntigravityQuotaGroups(
  quotaSummaryRes: Record<string, unknown> | null,
  userStatusRes: Record<string, unknown> | null
): { planLabel: string | null; windows: QuotaWindow[] } {
  const windows: QuotaWindow[] = [];
  const summaryRoot = (quotaSummaryRes?.response || quotaSummaryRes || {}) as Record<string, unknown>;
  const groups = Array.isArray(summaryRoot.groups) ? summaryRoot.groups : [];

  for (let i = 0; i < groups.length; i++) {
    const g = groups[i] as Record<string, unknown>;
    const title = String(g.displayName || g.name || g.groupId || `模型池 ${i + 1}`).trim();
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    for (let j = 0; j < buckets.length; j++) {
      const b = buckets[j] as Record<string, unknown>;
      let frac: number | null = null;
      if (typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)) {
        frac = b.remainingFraction;
      } else if (typeof b.remainingPercent === 'number' && Number.isFinite(b.remainingPercent)) {
        frac = b.remainingPercent / 100;
      } else if (b.disabled) {
        frac = 0;
      }
      if (frac === null) continue;
      const pct = Math.max(0, Math.min(100, Math.round(frac * 1000) / 10));
      const rawWindowKey = String(b.window || b.bucketId || '');
      const winStr = formatBucketWindowLabel(rawWindowKey);
      windows.push({
        id: `agy-${g.groupId || i}-${b.bucketId || j}`,
        label: winStr && !title.toLowerCase().includes(winStr.toLowerCase()) ? `${title} (${winStr})` : title,
        windowMinutes: inferBucketWindowMinutes(rawWindowKey),
        remainingPercent: pct,
        usedPercent: Math.round((100 - pct) * 10) / 10,
        resetsAtMs: parseResetMs(b.resetTime || b.reset_time),
        source: 'official'
      });
    }
  }

  const userRoot = (userStatusRes?.userStatus || userStatusRes || {}) as Record<string, unknown>;
  if (windows.length === 0) {
    const configs = (userRoot.cascadeModelConfigData as Record<string, unknown> | undefined)?.clientModelConfigs;
    if (Array.isArray(configs)) {
      const seen = new Set<string>();
      for (const cfg of configs) {
        const c = cfg as Record<string, unknown>;
        const label = String(c.label || c.modelOrAlias || '').trim();
        const quotaInfo = c.quotaInfo as Record<string, unknown> | undefined;
        if (!label || !quotaInfo || typeof quotaInfo.remainingFraction !== 'number') continue;
        const base = label.replace(/\s*\((Low|Medium|High|XHigh|Fast|Thinking)\)\s*$/i, '').trim();
        if (seen.has(base)) continue;
        seen.add(base);
        const pct = Math.max(0, Math.min(100, Math.round(quotaInfo.remainingFraction * 1000) / 10));
        windows.push({
          id: `agy-model-${base}`,
          label: base,
          windowMinutes: null,
          remainingPercent: pct,
          usedPercent: Math.round((100 - pct) * 10) / 10,
          resetsAtMs: parseResetMs(quotaInfo.resetTime),
          source: 'official'
        });
      }
    }
  }

  windows.sort((a, b) => a.remainingPercent - b.remainingPercent);

  const planObj = (userRoot.planStatus as Record<string, unknown> | undefined)?.planInfo as
    | Record<string, unknown>
    | undefined;
  const planName = typeof planObj?.planName === 'string' ? planObj.planName.trim() : null;
  return {
    planLabel: planName || null,
    windows
  };
}

export function scanAntigravityTranscripts(homeDir: string, nowMs: number): {
  dailyStats: DailyTokenStat[];
  recentWorkspaces: string[];
} {
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const dayKeys = getLastNDaysKeys(7, nowMs);
  const dayMap = new Map<string, DailyTokenStat>();
  for (const k of dayKeys) {
    dayMap.set(k, {
      date: k,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0
    });
  }
  const workspacesSet = new Set<string>();
  const cutoffMs = nowMs - 8 * 86400_000;

  let convDirs: fs.Dirent[];
  try {
    convDirs = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return { dailyStats: Array.from(dayMap.values()), recentWorkspaces: [] };
  }

  for (const entry of convDirs) {
    if (!entry.isDirectory()) continue;
    const tPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    let st: fs.Stats;
    try {
      st = fs.statSync(tPath);
      if (st.mtimeMs < cutoffMs) continue;
    } catch {
      continue;
    }

    let text = '';
    try {
      text = fs.readFileSync(tPath, 'utf8');
    } catch {
      continue;
    }

    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(trimmed);
      } catch {
        continue;
      }

      if (typeof row.workspace === 'string' && row.workspace.trim()) {
        workspacesSet.add(row.workspace.trim());
      }

      // Real Antigravity transcript.jsonl stores input_tokens / cache_read_tokens / output_tokens / created_at at top level
      const nestedUsage = (row.usage || (row.message as Record<string, unknown> | undefined)?.usage) as
        | Record<string, unknown>
        | undefined;
      const usageSource = nestedUsage && typeof nestedUsage === 'object' ? nestedUsage : row;

      const rawInputTotal = Number(usageSource.input_tokens ?? usageSource.inputTokens ?? usageSource.promptTokenCount ?? 0);
      const cached = Number(
        usageSource.cache_read_tokens ??
          usageSource.cachedInputTokens ??
          usageSource.cachedContentTokenCount ??
          usageSource.cache_read_input_tokens ??
          0
      );
      const thinking = Number(usageSource.thinking_tokens ?? usageSource.thinkingTokens ?? 0);
      const rawOutput = Number(usageSource.output_tokens ?? usageSource.outputTokens ?? usageSource.candidatesTokenCount ?? 0);
      const output = rawOutput + (Number.isFinite(thinking) && thinking > 0 ? thinking : 0);

      // Some formats count cached tokens inside input_tokens; guard non-negative uncached input
      const input = rawInputTotal >= cached && usageSource.cache_read_tokens === undefined
        ? rawInputTotal - cached
        : rawInputTotal;

      if (input <= 0 && cached <= 0 && output <= 0) continue;

      const rawTs = row.created_at ?? row.timestamp;
      const ts = rawTs ? Date.parse(String(rawTs)) : st.mtimeMs;
      const dateKey = formatLocalDateKey(Number.isFinite(ts) ? ts : st.mtimeMs);
      const bucket = dayMap.get(dateKey);
      if (!bucket) continue;

      const model = String(row.model || 'gemini-4');
      bucket.inputTokens += Math.max(0, input);
      bucket.cachedInputTokens += Math.max(0, cached);
      bucket.outputTokens += Math.max(0, output);
      bucket.totalTokens += Math.max(0, input) + Math.max(0, cached) + Math.max(0, output);
      bucket.costUsd += estimateTokenCostUsd(
        { inputTokens: Math.max(0, input), cachedInputTokens: Math.max(0, cached), outputTokens: Math.max(0, output) },
        model,
        'antigravity'
      );
    }
  }

  const dailyStats = dayKeys.map(k => {
    const s = dayMap.get(k)!;
    return { ...s, costUsd: Math.round(s.costUsd * 10000) / 10000 };
  });

  return { dailyStats, recentWorkspaces: Array.from(workspacesSet).slice(0, 12) };
}

export async function collectAntigravitySnapshot(options: { homeDir?: string; nowMs?: number } = {}): Promise<{
  snapshot: AgentQuotaSnapshot;
  sessions: ActiveSessionInfo[];
  recentWorkspaces: string[];
}> {
  const nowMs = options.nowMs ?? Date.now();
  const homeDir = options.homeDir || os.homedir();
  const local = scanAntigravityTranscripts(homeDir, nowMs);
  const hubs = discoverLiveDaemonHubs(homeDir);

  let planLabel: string | null = null;
  let windows: QuotaWindow[] = [];
  let dataSource: AgentQuotaSnapshot['dataSource'] = 'unavailable';
  let error: string | undefined;
  const sessions: ActiveSessionInfo[] = [];

  if (hubs.length === 0) {
    error = 'Antigravity 未运行';
  } else {
    const hub = hubs[0];
    const [uRes, qRes, convRes] = await Promise.allSettled([
      callLanguageServer(hub, 'GetUserStatus', {}),
      callLanguageServer(hub, 'RetrieveUserQuotaSummary', {}),
      callConversationService(hub, 'ListConversations', { pageSize: 10, includeArchived: false })
    ]);

    const userStatus = uRes.status === 'fulfilled' ? uRes.value : null;
    const quotaSummary = qRes.status === 'fulfilled' ? qRes.value : null;
    const parsed = parseAntigravityQuotaGroups(quotaSummary, userStatus);
    planLabel = parsed.planLabel;
    windows = parsed.windows;
    if (windows.length > 0) {
      dataSource = 'official';
    } else {
      error = 'Antigravity 暂未返回配额组';
    }

    if (convRes.status === 'fulfilled' && Array.isArray(convRes.value?.conversations)) {
      for (const c of convRes.value.conversations.slice(0, 6)) {
        sessions.push({
          id: `agy-${c.conversationId || c.id || Math.random()}`,
          agent: 'antigravity',
          title: String(c.title || c.state?.summary || 'Antigravity 会话'),
          workspacePath: c.workspacePath || null,
          status: c.state?.running ? 'running' : 'idle',
          updatedAtMs: c.updatedAt ? Date.parse(c.updatedAt) || nowMs : nowMs
        });
      }
    }
  }

  const todayStats = local.dailyStats[local.dailyStats.length - 1] || {
    date: formatLocalDateKey(nowMs),
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0
  };

  return {
    snapshot: {
      agent: 'antigravity',
      displayName: 'Antigravity',
      enabled: true,
      planLabel,
      bottleneckPercent: computeBottleneckPercent(windows),
      windows,
      activityState: sessions.some(s => s.status === 'running') ? 'running' : 'idle',
      lastUpdatedMs: nowMs,
      dataSource,
      error,
      todayStats,
      sevenDayStats: local.dailyStats,
      sevenDayTotalTokens: local.dailyStats.reduce((a, b) => a + b.totalTokens, 0),
      sevenDayTotalCostUsd: Math.round(local.dailyStats.reduce((a, b) => a + b.costUsd, 0) * 10000) / 10000
    },
    sessions,
    recentWorkspaces: local.recentWorkspaces
  };
}
