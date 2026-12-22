import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import type { QuotaWindow } from '../../../shared/domain';
import { MINUTE } from '../../../shared/time';
import { percent, type QuotaProvider } from './types';

type Json = Record<string, unknown>;

export function resolveCodexExecutable(localAppData = process.env.LOCALAPPDATA ?? ''): string | null {
  const candidates: string[] = [];
  if (localAppData) {
    candidates.push(path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    const root = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    candidates.push(path.join(root, 'codex.exe'));
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (e.isDirectory()) candidates.push(path.join(root, e.name, 'codex.exe'));
      }
    } catch {
      // not installed there
    }
  }
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1');
    if (clean) candidates.push(path.join(clean, exe));
  }
  return (
    candidates.find(p => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    }) ?? null
  );
}

function windowLabel(minutes: number | null): string {
  if (!minutes) return '额度';
  if (minutes >= 1300) return `${Math.round(minutes / 1440)}天`;
  if (minutes >= 60) return `${Math.round(minutes / 60)}小时`;
  return `${minutes}分钟`;
}

/** Understands both the app-server (camelCase) and the session log (snake_case) shapes. */
export function normalizeCodexRateLimits(
  limits: Json | null | undefined,
  observedAtMs: number
): { planLabel: string | null; windows: QuotaWindow[] } {
  const windows: QuotaWindow[] = [];
  for (const slot of ['primary', 'secondary'] as const) {
    const raw = limits?.[slot] as Json | null | undefined;
    if (!raw || typeof raw !== 'object') continue;
    const used = Number(raw.usedPercent ?? raw.used_percent ?? NaN);
    if (!Number.isFinite(used) || used < 0) continue;
    const minutes = Number(raw.windowDurationMins ?? raw.window_minutes) || null;
    const resetRaw = Number(raw.resetsAt ?? raw.resets_at);
    const resetIn = Number(raw.resets_in_seconds ?? NaN);
    windows.push({
      id: `codex-${slot}-${minutes ?? 'unknown'}`,
      label: windowLabel(minutes),
      windowMinutes: minutes,
      remainingPercent: percent(100 - used),
      resetsAtMs:
        resetRaw > 0
          ? resetRaw > 1e12
            ? resetRaw
            : resetRaw * 1000
          : Number.isFinite(resetIn)
            ? observedAtMs + resetIn * 1000
            : null
    });
  }
  windows.sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
  const plan = limits?.planType ?? limits?.plan_type;
  return { planLabel: typeof plan === 'string' && plan.trim() ? `Codex ${plan.trim()}` : null, windows };
}

/** One short-lived `codex app-server` conversation: initialize → account → rate limits. */
export function readLiveRateLimits(
  exe: string,
  nowMs: number,
  timeoutMs = 12_000
): Promise<{ planLabel: string | null; windows: QuotaWindow[] }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(exe, ['app-server', '--stdio'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const rl = readline.createInterface({ input: proc.stdout });
    let settled = false;
    let plan: string | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      proc.stdin.destroy();
      proc.kill();
      fn();
    };
    const fail = (message: string) => finish(() => reject(new Error(message)));
    const timer = setTimeout(() => fail('Codex 没有在 12 秒内应答'), timeoutMs);
    const send = (msg: Json) => proc.stdin.write(`${JSON.stringify(msg)}\n`);

    proc.on('error', err => fail(`无法启动 Codex：${err.message}`));
    proc.on('close', () => fail('Codex 服务提前退出'));
    proc.stdin.on('error', () => fail('Codex 服务提前退出'));

    rl.on('line', line => {
      let msg: Json;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const result = (msg.result ?? {}) as Json;
      if (msg.id === 1) {
        if (msg.error) return fail('Codex 拒绝了连接');
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (msg.id === 2) {
        const type = (result.account as Json | undefined)?.planType;
        if (typeof type === 'string' && type.trim()) plan = `Codex ${type.trim()}`;
        send({ id: 3, method: 'account/rateLimits/read', params: {} });
      } else if (msg.id === 3) {
        if (msg.error) return fail('Codex 读不到额度，可能还没有登录');
        const byId = result.rateLimitsByLimitId as Record<string, Json> | null | undefined;
        const norm = normalizeCodexRateLimits((byId?.codex ?? result.rateLimits) as Json | undefined, nowMs);
        if (norm.windows.length === 0) return fail('Codex 没有返回额度窗口');
        finish(() => resolve({ planLabel: norm.planLabel ?? plan, windows: norm.windows }));
      }
    });

    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent_flyout', title: 'Agent Flyout', version: '1.0.0' } } });
  });
}

export const codexProvider: QuotaProvider = {
  agent: 'codex',
  // Starting a process is not free, and an active Codex reports its limits through the log anyway.
  activeEveryMs: 5 * MINUTE,
  idleEveryMs: 15 * MINUTE,
  async read({ nowMs, fromLogs }) {
    if (fromLogs && nowMs - fromLogs.atMs < 2 * MINUTE) return fromLogs;
    const exe = resolveCodexExecutable();
    if (!exe) {
      if (fromLogs) return null;
      throw new Error('没有找到 Codex CLI');
    }
    return { source: 'official', atMs: nowMs, ...(await readLiveRateLimits(exe, nowMs)) };
  },
  fallback: ({ fromLogs }) => fromLogs
};
