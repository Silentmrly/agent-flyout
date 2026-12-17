import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentQuotaSnapshot, DailyTokenStat, QuotaWindow } from '../../shared/types';
import { computeBottleneckPercent, estimateTokenCostUsd, formatLocalDateKey, getLastNDaysKeys } from '../../shared/pricing';
import { proxiedHttpsRequest } from '../net/proxy';
import { JsonlTailCache } from './jsonlTail';

export interface ClaudeCollectorOptions {
  homeDir?: string;
  nowMs?: number;
  fiveHourBudgetTokens?: number;
  sevenDayBudgetTokens?: number;
  oauthToken?: string;
  skipRemoteQuota?: boolean;
  /** Minimum gap between calls to the usage endpoint (default 60s). */
  remoteMinIntervalMs?: number;
  /** Injected for tests; defaults to the real HTTPS call. */
  fetchOfficialUsage?: (token: string) => Promise<QuotaWindow[] | null>;
}

/**
 * The collector runs every few seconds while Claude is writing logs. Calling
 * the usage endpoint that often risks rate limiting, and a single failed call
 * used to flip the card from official numbers to the rough local estimate.
 * So: at most one remote call per interval, and a recent official answer is
 * reused when a call is skipped or fails.
 */
const REMOTE_MIN_INTERVAL_MS = 60_000;
const REMOTE_REUSE_MAX_AGE_MS = 15 * 60_000;
let remoteUsageCache: {
  tokenKey: string;
  attemptAtMs: number;
  okAtMs: number;
  windows: QuotaWindow[] | null;
} | null = null;

function tokenKeyOf(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

export function resetClaudeRemoteUsageCache(): void {
  remoteUsageCache = null;
}

async function getOfficialUsageThrottled(
  token: string,
  nowMs: number,
  minIntervalMs: number,
  fetcher: (token: string) => Promise<QuotaWindow[] | null> = fetchClaudeOfficialUsage
): Promise<QuotaWindow[] | null> {
  const key = tokenKeyOf(token);
  const cache = remoteUsageCache && remoteUsageCache.tokenKey === key ? remoteUsageCache : null;
  const reusable = cache?.windows && nowMs - cache.okAtMs <= REMOTE_REUSE_MAX_AGE_MS ? cache.windows : null;
  if (cache && nowMs - cache.attemptAtMs < minIntervalMs) {
    return reusable;
  }
  const fresh = await fetcher(token);
  if (fresh) {
    remoteUsageCache = { tokenKey: key, attemptAtMs: nowMs, okAtMs: nowMs, windows: fresh };
    return fresh;
  }
  remoteUsageCache = {
    tokenKey: key,
    attemptAtMs: nowMs,
    okAtMs: cache?.okAtMs ?? 0,
    windows: cache?.windows ?? null
  };
  return reusable;
}

/** ~/.claude.json can be several MB; parse it again only when it changes. */
let claudeJsonCache: { path: string; mtimeMs: number; size: number; projects: string[] } | null = null;

function readClaudeJsonProjects(claudeJsonPath: string): string[] {
  let st: fs.Stats;
  try {
    st = fs.statSync(claudeJsonPath);
  } catch {
    return [];
  }
  if (
    claudeJsonCache &&
    claudeJsonCache.path === claudeJsonPath &&
    claudeJsonCache.mtimeMs === st.mtimeMs &&
    claudeJsonCache.size === st.size
  ) {
    return claudeJsonCache.projects;
  }
  let projects: string[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')) as { projects?: Record<string, unknown> };
    if (parsed.projects && typeof parsed.projects === 'object') {
      projects = Object.keys(parsed.projects);
    }
  } catch {
    // half-written or invalid: don't cache, try again next time
    return claudeJsonCache?.path === claudeJsonPath ? claudeJsonCache.projects : [];
  }
  claudeJsonCache = { path: claudeJsonPath, mtimeMs: st.mtimeMs, size: st.size, projects };
  return projects;
}

interface ClaudeUsageItem {
  input: number;
  cacheCreate: number;
  cacheRead: number;
  output: number;
  ts: number;
  model: string;
}

interface ClaudeFileState {
  items: Map<string, ClaudeUsageItem>;
  workspaces: Set<string>;
}

/** Parsed per-file state survives between refreshes; only appended bytes are re-read. */
const claudeLogCache = new JsonlTailCache<ClaudeFileState>(
  () => ({ items: new Map(), workspaces: new Set() }),
  (state, row, file) => {
    if (typeof row.cwd === 'string' && row.cwd.trim()) {
      state.workspaces.add(row.cwd.trim());
    }
    const msg = row.message as Record<string, unknown> | undefined;
    const usage = msg?.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== 'object') return;

    const ts = row.timestamp ? Date.parse(String(row.timestamp)) : file.mtimeMs;
    const validTs = Number.isFinite(ts) ? ts : file.mtimeMs;
    const msgId = String(msg?.id || row.uuid || `${file.path}:${validTs}`);
    const item: ClaudeUsageItem = {
      input: Number(usage.input_tokens || 0),
      cacheCreate: Number(usage.cache_creation_input_tokens || 0),
      cacheRead: Number(usage.cache_read_input_tokens || 0),
      output: Number(usage.output_tokens || 0),
      ts: validTs,
      model: String(msg?.model || 'claude-sonnet-4')
    };
    const prev = state.items.get(msgId);
    if (!prev || item.output >= prev.output) {
      state.items.set(msgId, item);
    }
  }
);

function collectJsonlFiles(
  dir: string,
  cutoffMs: number,
  out: Array<{ path: string; mtimeMs: number; size: number }> = []
) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, cutoffMs, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) {
          out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // ignore
      }
    }
  }
  return out;
}

function decodeClaudeProjectFolder(folderName: string): string | null {
  // Example: C--claude-work -> C:\claude-work (best effort)
  const m = folderName.match(/^([A-Za-z])--(.+)$/);
  if (!m) return null;
  return `${m[1].toUpperCase()}:\\${m[2].replace(/-/g, '\\')}`;
}

export function scanClaudeLocalLogs(
  homeDir: string,
  nowMs = Date.now()
): {
  dailyStats: DailyTokenStat[];
  fiveHourWeightedTokens: number;
  sevenDayWeightedTokens: number;
  oldest5hTs: number | null;
  recentWorkspaces: string[];
} {
  const projectsDir = path.join(homeDir, '.claude', 'projects');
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

  const cutoff7d = nowMs - 7 * 86400_000;
  const cutoff5h = nowMs - 5 * 3600_000;
  const files = collectJsonlFiles(projectsDir, cutoff7d - 86400_000).sort((a, b) => b.mtimeMs - a.mtimeMs);

  const seenMsgIds = new Map<string, ClaudeUsageItem>();
  const workspacesSet = new Set<string>();
  let oldest5hTs: number | null = null;

  for (const f of files) {
    const state = claudeLogCache.read(f.path, f);
    for (const ws of state.workspaces) workspacesSet.add(ws);
    // Claude streams multiple lines for same message.id; keep highest output count
    for (const [msgId, item] of state.items) {
      const prev = seenMsgIds.get(msgId);
      if (!prev || item.output >= prev.output) {
        seenMsgIds.set(msgId, item);
      }
    }
  }
  claudeLogCache.retainOnly(new Set(files.map(f => f.path)));

  // Read real project paths from ~/.claude.json (`projects` object keys)
  try {
    for (const p of readClaudeJsonProjects(path.join(homeDir, '.claude.json'))) {
      const low = p.toLowerCase();
      if (low.includes('appdata\\local\\claude\\data') || low.includes('scratch-workspaces')) continue;
      if (fs.existsSync(p)) {
        workspacesSet.add(p);
      }
    }
  } catch {
    // ignore
  }

  // Fallback workspace extraction from folder names if cwd wasn't recorded
  try {
    for (const dir of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const guessed = decodeClaudeProjectFolder(dir.name);
      if (guessed && fs.existsSync(guessed)) {
        workspacesSet.add(guessed);
      }
    }
  } catch {
    // ignore
  }

  let fiveHourWeightedTokens = 0;
  let sevenDayWeightedTokens = 0;

  for (const item of seenMsgIds.values()) {
    const dateKey = formatLocalDateKey(item.ts);
    const bucket = dayMap.get(dateKey);
    const totalRaw = item.input + item.cacheCreate + item.cacheRead + item.output;

    if (bucket) {
      bucket.inputTokens += item.input + item.cacheCreate;
      bucket.cachedInputTokens += item.cacheRead;
      bucket.outputTokens += item.output;
      bucket.totalTokens += totalRaw;
      bucket.costUsd += estimateTokenCostUsd(
        {
          inputTokens: item.input,
          cacheCreationTokens: item.cacheCreate,
          cachedInputTokens: item.cacheRead,
          outputTokens: item.output
        },
        item.model,
        'claude'
      );
    }

    // Weighted quota consumption (cache_read weighted 0.1x, output weighted 3x)
    const weighted = item.input + item.cacheCreate + item.cacheRead * 0.1 + item.output * 3;
    if (item.ts >= cutoff7d) {
      sevenDayWeightedTokens += weighted;
    }
    if (item.ts >= cutoff5h) {
      fiveHourWeightedTokens += weighted;
      if (oldest5hTs === null || item.ts < oldest5hTs) {
        oldest5hTs = item.ts;
      }
    }
  }

  const dailyStats = dayKeys.map(k => {
    const s = dayMap.get(k)!;
    return { ...s, costUsd: Math.round(s.costUsd * 10000) / 10000 };
  });

  return {
    dailyStats,
    fiveHourWeightedTokens,
    sevenDayWeightedTokens,
    oldest5hTs,
    recentWorkspaces: Array.from(workspacesSet).slice(0, 12)
  };
}

function readClaudeCredentialsToken(homeDir: string): string | null {
  const credPath = path.join(homeDir, '.claude', '.credentials.json');
  try {
    if (!fs.existsSync(credPath)) return null;
    const data = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const token = data?.claudeAiOauth?.accessToken || data?.accessToken || null;
    return typeof token === 'string' && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

async function fetchClaudeOfficialUsage(token: string): Promise<QuotaWindow[] | null> {
  try {
    const res = await proxiedHttpsRequest('https://api.anthropic.com/api/oauth/usage', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json'
      },
      timeoutMs: 6000
    });
    if (res.statusCode !== 200) return null;
    const data = JSON.parse(res.body) as Record<string, { utilization?: number; resets_at?: string } | null>;
    const windows: QuotaWindow[] = [];
    if (data.five_hour && typeof data.five_hour.utilization === 'number') {
      const used = Math.max(0, Math.min(100, data.five_hour.utilization));
      windows.push({
        id: 'claude-5h',
        label: '5h额度',
        windowMinutes: 300,
        remainingPercent: Math.round((100 - used) * 10) / 10,
        usedPercent: Math.round(used * 10) / 10,
        resetsAtMs: data.five_hour.resets_at ? Date.parse(data.five_hour.resets_at) || null : null,
        source: 'official'
      });
    }
    if (data.seven_day && typeof data.seven_day.utilization === 'number') {
      const used = Math.max(0, Math.min(100, data.seven_day.utilization));
      windows.push({
        id: 'claude-7d',
        label: '7天额度',
        windowMinutes: 10080,
        remainingPercent: Math.round((100 - used) * 10) / 10,
        usedPercent: Math.round(used * 10) / 10,
        resetsAtMs: data.seven_day.resets_at ? Date.parse(data.seven_day.resets_at) || null : null,
        source: 'official'
      });
    }
    return windows.length > 0 ? windows : null;
  } catch {
    return null;
  }
}

export async function collectClaudeSnapshot(options: ClaudeCollectorOptions = {}): Promise<{
  snapshot: AgentQuotaSnapshot;
  recentWorkspaces: string[];
}> {
  const nowMs = options.nowMs ?? Date.now();
  const homeDir = options.homeDir || os.homedir();
  const local = scanClaudeLocalLogs(homeDir, nowMs);

  let windows: QuotaWindow[] | null = null;
  let dataSource: AgentQuotaSnapshot['dataSource'] = 'local_estimate';

  const token = options.oauthToken?.trim() || readClaudeCredentialsToken(homeDir);
  if (token && !options.skipRemoteQuota) {
    const official = await getOfficialUsageThrottled(
      token,
      nowMs,
      options.remoteMinIntervalMs ?? REMOTE_MIN_INTERVAL_MS,
      options.fetchOfficialUsage
    );
    if (official) {
      windows = official;
      dataSource = 'official';
    }
  }

  if (!windows) {
    const budget5h = Math.max(1000, options.fiveHourBudgetTokens ?? 25_000_000);
    const budget7d = Math.max(1000, options.sevenDayBudgetTokens ?? 150_000_000);
    const used5h = Math.min(100, (local.fiveHourWeightedTokens / budget5h) * 100);
    const used7d = Math.min(100, (local.sevenDayWeightedTokens / budget7d) * 100);

    windows = [
      {
        id: 'claude-5h-est',
        label: '5h本地测算',
        windowMinutes: 300,
        remainingPercent: Math.round((100 - used5h) * 10) / 10,
        usedPercent: Math.round(used5h * 10) / 10,
        resetsAtMs: local.oldest5hTs ? local.oldest5hTs + 5 * 3600_000 : null,
        source: 'local_estimate'
      },
      {
        id: 'claude-7d-est',
        label: '7天本地测算',
        windowMinutes: 10080,
        remainingPercent: Math.round((100 - used7d) * 10) / 10,
        usedPercent: Math.round(used7d * 10) / 10,
        resetsAtMs: null,
        source: 'local_estimate'
      }
    ];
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
      agent: 'claude',
      displayName: 'Claude',
      enabled: true,
      planLabel: dataSource === 'official' ? 'Claude OAuth' : 'Claude 本地测算',
      bottleneckPercent: computeBottleneckPercent(windows),
      windows,
      activityState: 'idle',
      lastUpdatedMs: nowMs,
      dataSource,
      todayStats,
      sevenDayStats: local.dailyStats,
      sevenDayTotalTokens: local.dailyStats.reduce((a, b) => a + b.totalTokens, 0),
      sevenDayTotalCostUsd: Math.round(local.dailyStats.reduce((a, b) => a + b.costUsd, 0) * 10000) / 10000
    },
    recentWorkspaces: local.recentWorkspaces
  };
}
