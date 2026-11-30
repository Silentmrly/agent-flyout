import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import type { AgentQuotaSnapshot, DailyTokenStat, QuotaWindow } from '../../shared/types';
import { computeBottleneckPercent, estimateTokenCostUsd, formatLocalDateKey, getLastNDaysKeys } from '../../shared/pricing';

export interface CodexCollectorOptions {
  homeDir?: string;
  localAppData?: string;
  codexExePath?: string;
  nowMs?: number;
  skipLiveRpc?: boolean;
}

export function resolveCodexExecutable(options: CodexCollectorOptions = {}): string | null {
  if (options.codexExePath && fs.existsSync(options.codexExePath)) {
    return options.codexExePath;
  }
  const localData = options.localAppData || process.env.LOCALAPPDATA || '';
  const candidates: string[] = [];
  if (localData) {
    candidates.push(path.join(localData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    const oaiRoot = path.join(localData, 'OpenAI', 'Codex', 'bin');
    candidates.push(path.join(oaiRoot, 'codex.exe'));
    try {
      for (const entry of fs.readdirSync(oaiRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidates.push(path.join(oaiRoot, entry.name, 'codex.exe'));
        }
      }
    } catch {
      // ignore
    }
  }
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // ignore
    }
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    const cleaned = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!cleaned) continue;
    const p = path.join(cleaned, process.platform === 'win32' ? 'codex.exe' : 'codex');
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

function normalizeResetMs(rawReset: unknown): number | null {
  const num = Number(rawReset);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num > 1e12 ? num : num * 1000;
}

function windowLabelFromMinutes(mins: number | null): string {
  if (!mins || !Number.isFinite(mins)) return '配额窗口';
  if (mins >= 9000) return '7天额度';
  if (mins >= 1300) return `${Math.round(mins / 1440)}天额度`;
  if (mins >= 60) return `${Math.round(mins / 60)}h额度`;
  return `${mins}m额度`;
}

export function normalizeCodexRateLimits(
  rateLimits: Record<string, unknown> | null | undefined,
  source: 'official' | 'local_estimate'
): { planLabel: string | null; windows: QuotaWindow[] } {
  if (!rateLimits || typeof rateLimits !== 'object') {
    return { planLabel: null, windows: [] };
  }
  const windows: QuotaWindow[] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const raw = rateLimits[key] as Record<string, unknown> | null | undefined;
    if (!raw || typeof raw !== 'object') continue;
    const mins = Number(raw.windowDurationMins ?? raw.window_minutes ?? 0);
    const used = Number(raw.usedPercent ?? raw.used_percent);
    if (!Number.isFinite(used) || used < 0 || used > 100) continue;
    const remaining = Math.max(0, Math.min(100, Math.round((100 - used) * 10) / 10));
    windows.push({
      id: `codex-${key}-${mins || 'unknown'}`,
      label: windowLabelFromMinutes(mins || null),
      windowMinutes: mins > 0 ? mins : null,
      remainingPercent: remaining,
      usedPercent: Math.round(used * 10) / 10,
      resetsAtMs: normalizeResetMs(raw.resetsAt ?? raw.resets_at),
      source
    });
  }
  windows.sort((a, b) => (a.windowMinutes ?? 999999) - (b.windowMinutes ?? 999999));
  const rawPlan = rateLimits.planType ?? rateLimits.plan_type;
  const planLabel = typeof rawPlan === 'string' && rawPlan.trim() ? `Codex ${rawPlan.trim()}` : null;
  return { planLabel, windows };
}

export function fetchCodexLiveRateLimits(cliPath: string, timeoutMs = 12000): Promise<{
  ok: boolean;
  planLabel: string | null;
  windows: QuotaWindow[];
  error?: string;
}> {
  return new Promise(resolve => {
    let finished = false;
    let proc: ReturnType<typeof spawn> | null = null;
    let rl: readline.Interface | null = null;
    let planHint: string | null = null;
    let expectedId = 1;

    const done = (res: { ok: boolean; planLabel: string | null; windows: QuotaWindow[]; error?: string }) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      rl?.close();
      try {
        proc?.stdin?.end();
        proc?.kill();
      } catch {
        // ignore
      }
      resolve(res);
    };

    const timer = setTimeout(() => done({ ok: false, planLabel: null, windows: [], error: 'Codex RPC 超时' }), timeoutMs);

    try {
      proc = spawn(cliPath, ['app-server', '--stdio'], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      return done({ ok: false, planLabel: null, windows: [], error: String(err) });
    }

    const send = (obj: Record<string, unknown>) => {
      try {
        proc?.stdin?.write(JSON.stringify(obj) + '\n');
      } catch {
        // ignore
      }
    };

    proc.on('error', err => done({ ok: false, planLabel: null, windows: [], error: err.message }));
    proc.on('close', () => done({ ok: false, planLabel: null, windows: [], error: 'Codex 服务提前关闭' }));

    if (proc.stdout) {
      rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', line => {
        if (finished || line.length > 2 * 1024 * 1024) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.id !== expectedId) return;

        if (msg.id === 1) {
          if (msg.error) return done({ ok: false, planLabel: null, windows: [], error: 'Codex initialize 失败' });
          send({ method: 'initialized', params: {} });
          expectedId = 2;
          send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        } else if (msg.id === 2) {
          const result = (msg.result || {}) as Record<string, unknown>;
          const account = (result.account || {}) as Record<string, unknown>;
          if (typeof account.planType === 'string' && account.planType.trim()) {
            planHint = `Codex ${account.planType.trim()}`;
          }
          expectedId = 3;
          send({ id: 3, method: 'account/rateLimits/read', params: {} });
        } else if (msg.id === 3) {
          if (msg.error) {
            return done({ ok: false, planLabel: planHint, windows: [], error: '无法读取 Codex 额度' });
          }
          const result = (msg.result || {}) as Record<string, unknown>;
          const byId = result.rateLimitsByLimitId as Record<string, Record<string, unknown>> | null | undefined;
          const rawLimit = (byId?.codex || result.rateLimits) as Record<string, unknown> | undefined;
          const normalized = normalizeCodexRateLimits(rawLimit, 'official');
          done({
            ok: normalized.windows.length > 0,
            planLabel: normalized.planLabel || planHint,
            windows: normalized.windows,
            error: normalized.windows.length === 0 ? '未返回额度窗口' : undefined
          });
        }
      });
    }

    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'agent_flyout', title: 'Agent Flyout', version: '0.1.0' } }
    });
  });
}

function collectJsonlFiles(dir: string, cutoffMs: number, out: Array<{ path: string; mtimeMs: number }> = []) {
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
          out.push({ path: full, mtimeMs: st.mtimeMs });
        }
      } catch {
        // ignore
      }
    }
  }
  return out;
}

export function scanCodexLocalSessions(homeDir: string, nowMs = Date.now()): {
  latestRateLimits: { planLabel: string | null; windows: QuotaWindow[]; observedAtMs: number } | null;
  dailyStats: DailyTokenStat[];
  recentWorkspaces: string[];
  latestApprovalPending: boolean;
} {
  const sessionsRoot = path.join(homeDir, '.codex', 'sessions');
  const dayKeys = getLastNDaysKeys(7, nowMs);
  const dayMap = new Map<string, DailyTokenStat>();
  for (const key of dayKeys) {
    dayMap.set(key, {
      date: key,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0
    });
  }

  const cutoffMs = nowMs - 8 * 86400_000;
  const files = collectJsonlFiles(sessionsRoot, cutoffMs).sort((a, b) => b.mtimeMs - a.mtimeMs);
  let latestRateLimits: { planLabel: string | null; windows: QuotaWindow[]; observedAtMs: number } | null = null;
  const workspacesSet = new Set<string>();
  let latestApprovalPending = false;

  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx];
    let text = '';
    try {
      text = fs.readFileSync(file.path, 'utf8');
    } catch {
      continue;
    }

    let currentModel: string | null = null;
    let prevTotalInput = 0;
    let prevTotalCached = 0;
    let prevTotalOutput = 0;

    const lines = text.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(trimmed);
      } catch {
        continue;
      }

      const ts = row.timestamp ? Date.parse(String(row.timestamp)) : file.mtimeMs;
      const validTs = Number.isFinite(ts) ? ts : file.mtimeMs;
      const payload = (row.payload || {}) as Record<string, unknown>;

      if (row.type === 'session_meta' && typeof payload.cwd === 'string' && payload.cwd.trim()) {
        workspacesSet.add(payload.cwd.trim());
      }
      if (row.type === 'turn_context' && typeof payload.model === 'string') {
        currentModel = payload.model;
      }

      // Detect approval wait only on the newest active file (modified within 10 mins)
      if (idx === 0 && nowMs - file.mtimeMs < 10 * 60_000) {
        const pType = String(payload.type || row.type || '');
        if (pType === 'exec_approval_request' || pType === 'apply_patch_approval_request') {
          latestApprovalPending = true;
        } else if (
          pType === 'exec_command_end' ||
          pType === 'patch_apply_end' ||
          pType === 'task_complete' ||
          pType === 'agent_message'
        ) {
          latestApprovalPending = false;
        }
      }

      if (row.type === 'event_msg' && payload.type === 'token_count') {
        if (payload.rate_limits && (!latestRateLimits || validTs >= latestRateLimits.observedAtMs)) {
          const norm = normalizeCodexRateLimits(payload.rate_limits as Record<string, unknown>, 'local_estimate');
          if (norm.windows.length > 0) {
            latestRateLimits = {
              planLabel: norm.planLabel,
              windows: norm.windows,
              observedAtMs: validTs
            };
          }
        }

        const info = payload.info as Record<string, unknown> | null | undefined;
        if (info && typeof info === 'object') {
          const lastUsage = info.last_token_usage as Record<string, unknown> | undefined;
          const totalUsage = info.total_token_usage as Record<string, unknown> | undefined;

          let dInput = 0;
          let dCached = 0;
          let dOutput = 0;

          if (lastUsage && typeof lastUsage === 'object') {
            dCached = Number(lastUsage.cached_input_tokens || 0);
            const rawInput = Number(lastUsage.input_tokens || 0);
            dInput = Math.max(0, rawInput - dCached);
            dOutput = Number(lastUsage.output_tokens || 0) + Number(lastUsage.reasoning_output_tokens || 0);
          } else if (totalUsage && typeof totalUsage === 'object') {
            const tCached = Number(totalUsage.cached_input_tokens || 0);
            const tInput = Number(totalUsage.input_tokens || 0);
            const tOutput = Number(totalUsage.output_tokens || 0) + Number(totalUsage.reasoning_output_tokens || 0);
            dCached = Math.max(0, tCached - prevTotalCached);
            dInput = Math.max(0, tInput - prevTotalInput - dCached);
            dOutput = Math.max(0, tOutput - prevTotalOutput);
            prevTotalCached = tCached;
            prevTotalInput = tInput;
            prevTotalOutput = tOutput;
          }

          const dateKey = formatLocalDateKey(validTs);
          const bucket = dayMap.get(dateKey);
          if (bucket && (dInput > 0 || dCached > 0 || dOutput > 0)) {
            bucket.inputTokens += dInput;
            bucket.cachedInputTokens += dCached;
            bucket.outputTokens += dOutput;
            bucket.totalTokens += dInput + dCached + dOutput;
            bucket.costUsd += estimateTokenCostUsd(
              { inputTokens: dInput, cachedInputTokens: dCached, outputTokens: dOutput },
              currentModel,
              'codex'
            );
          }
        }
      }
    }
  }

  const dailyStats = dayKeys.map(k => {
    const s = dayMap.get(k)!;
    return { ...s, costUsd: Math.round(s.costUsd * 10000) / 10000 };
  });

  return {
    latestRateLimits,
    dailyStats,
    recentWorkspaces: Array.from(workspacesSet).slice(0, 12),
    latestApprovalPending
  };
}

export async function collectCodexSnapshot(options: CodexCollectorOptions = {}): Promise<{
  snapshot: AgentQuotaSnapshot;
  recentWorkspaces: string[];
}> {
  const nowMs = options.nowMs ?? Date.now();
  const homeDir = options.homeDir || os.homedir();
  const local = scanCodexLocalSessions(homeDir, nowMs);

  let planLabel = local.latestRateLimits?.planLabel ?? null;
  let windows = local.latestRateLimits?.windows ?? [];
  let dataSource: AgentQuotaSnapshot['dataSource'] = windows.length > 0 ? 'local_estimate' : 'unavailable';
  let error: string | undefined;

  if (!options.skipLiveRpc) {
    const cli = resolveCodexExecutable(options);
    if (cli) {
      const live = await fetchCodexLiveRateLimits(cli);
      if (live.ok && live.windows.length > 0) {
        windows = live.windows;
        planLabel = live.planLabel || planLabel;
        dataSource = 'official';
        error = undefined;
      } else if (windows.length === 0) {
        error = live.error;
      }
    } else if (windows.length === 0) {
      error = '未检测到 codex.exe';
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
      agent: 'codex',
      displayName: 'Codex',
      enabled: true,
      planLabel,
      bottleneckPercent: computeBottleneckPercent(windows),
      windows,
      activityState: local.latestApprovalPending ? 'waiting_approval' : 'idle',
      lastUpdatedMs: nowMs,
      dataSource,
      error,
      todayStats,
      sevenDayStats: local.dailyStats,
      sevenDayTotalTokens: local.dailyStats.reduce((a, b) => a + b.totalTokens, 0),
      sevenDayTotalCostUsd: Math.round(local.dailyStats.reduce((a, b) => a + b.costUsd, 0) * 10000) / 10000
    },
    recentWorkspaces: local.recentWorkspaces
  };
}
