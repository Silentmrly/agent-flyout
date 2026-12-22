import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/main/storage/database';
import { SettingsStore } from '../src/main/storage/settings';
import { UsageLedger } from '../src/main/telemetry/ledger';
import { LogIndexer } from '../src/main/telemetry/logIndexer';
import { LOG_SOURCES, type LogSink } from '../src/main/telemetry/logSources';
import { inferWindowMinutes, parseAntigravityQuota } from '../src/main/telemetry/providers/antigravity';
import { claudeProvider, parseClaudeUsage, readLocalLogin } from '../src/main/telemetry/providers/claude';
import { normalizeCodexRateLimits } from '../src/main/telemetry/providers/codex';
import { dshProvider } from '../src/main/telemetry/providers/dsh';
import { rollForward, type QuotaProvider } from '../src/main/telemetry/providers/types';
import { TelemetryService } from '../src/main/telemetry/service';
import { SessionTracker, matchWindow } from '../src/main/telemetry/sessions';
import { HOUR, onCleanup, silentProviders, tempDir, win, write } from './helpers';

const iso = (ago = 0) => new Date(Date.now() - ago).toISOString();

function setup() {
  const home = tempDir();
  const db = new Database(path.join(home, 'data'));
  onCleanup(() => db.close());
  const ledger = new UsageLedger(db);
  const seen = { quota: [] as unknown[], sessions: [] as Array<{ status: string; title: string | null }>, workspaces: new Set<string>() };
  const sink: Omit<LogSink, 'usage'> = {
    workspace: p => seen.workspaces.add(p),
    session: s => seen.sessions.push(s),
    quota: q => seen.quota.push(q)
  };
  const open = () => new LogIndexer(db, ledger, home, LOG_SOURCES, () => sink);
  return { home, db, ledger, seen, open, indexer: open() };
}

const claudeLine = (id: string, output: number, over: Record<string, unknown> = {}) => ({
  type: 'assistant',
  sessionId: 's1',
  uuid: Math.random().toString(),
  cwd: '/work/app',
  timestamp: iso(),
  message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: output } },
  ...over
});

describe('log indexer', () => {
  const file = (home: string) => path.join(home, '.claude', 'projects', 'p', 's1.jsonl');

  it('counts a streamed Claude message once, with its final size', async () => {
    const t = setup();
    write(file(t.home), [claudeLine('m1', 10), claudeLine('m1', 80), claudeLine('m2', 5)]);
    await t.indexer.scan('claude');
    expect(t.ledger.totals('claude', 0)).toMatchObject({ input: 300, cached: 2000, output: 85, total: 2385 });
    expect(t.seen.workspaces).toContain('/work/app');
  });

  it('reads only what was appended, also after a restart', async () => {
    const t = setup();
    write(file(t.home), [claudeLine('m1', 10)]);
    await t.indexer.scan('claude');
    fs.appendFileSync(file(t.home), `${JSON.stringify(claudeLine('m2', 7))}\n`);
    await t.open().scan('claude');
    await t.open().scan('claude');
    expect(t.ledger.totals('claude', 0).output).toBe(17);
  });

  it('waits for a half-written line and skips broken ones', async () => {
    const t = setup();
    const next = JSON.stringify(claudeLine('m2', 7));
    write(file(t.home), `${JSON.stringify(claudeLine('m1', 10))}\n{ broken\n${next.slice(0, 40)}`);
    await t.indexer.scan('claude');
    expect(t.ledger.totals('claude', 0).output).toBe(10);
    fs.appendFileSync(file(t.home), next.slice(40));
    await t.indexer.scan('claude');
    expect(t.ledger.totals('claude', 0).output).toBe(17);
  });

  it('reads a rewritten file again without counting it twice', async () => {
    const t = setup();
    write(file(t.home), [claudeLine('m1', 10), claudeLine('m2', 7)]);
    await t.indexer.scan('claude');
    write(file(t.home), [claudeLine('m1', 10)]);
    await t.indexer.scan('claude');
    expect(t.ledger.totals('claude', 0).output).toBe(17);
  });

  it('survives a line longer than the read chunk', async () => {
    const t = setup();
    const big = claudeLine('m1', 10, { padding: 'x'.repeat(5 * 1024 * 1024) });
    write(file(t.home), [big, claudeLine('m2', 7)]);
    await t.indexer.scan('claude');
    expect(t.ledger.totals('claude', 0).output).toBe(17);
  });

  it('takes Codex usage from the running total, so repeated events and reasoning tokens count once', async () => {
    const t = setup();
    const count = (input: number, cached: number, output: number) => ({
      type: 'event_msg',
      timestamp: iso(),
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 30 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 30 }
        },
        rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_in_seconds: 3600 }, plan_type: 'plus' }
      }
    });
    write(path.join(t.home, '.codex', 'sessions', '2026', 'rollout-1.jsonl'), [
      { type: 'session_meta', timestamp: iso(), payload: { id: 'c1', cwd: '/work/api' } },
      { type: 'turn_context', timestamp: iso(), payload: { cwd: '/work/api', model: 'gpt-5-codex' } },
      count(1000, 600, 50),
      count(1000, 600, 50),
      count(1800, 1200, 90)
    ]);
    await t.indexer.scan('codex');
    expect(t.ledger.totals('codex', 0)).toMatchObject({ input: 600, cached: 1200, output: 90 });
    expect(t.seen.quota.at(-1)).toMatchObject({ planLabel: 'Codex plus', windows: [{ remainingPercent: 75, label: '5小时' }] });
  });

  it('reads both Antigravity layouts', async () => {
    const t = setup();
    write(path.join(t.home, '.gemini', 'antigravity', 'brain', 'c', 'transcript.jsonl'), [
      { model: 'gemini-3-pro', input_tokens: 10000, cache_read_tokens: 50000, output_tokens: 400, thinking_tokens: 600, created_at: iso() },
      { workspace: '/work/site', usage: { inputTokens: 2000, cachedInputTokens: 500, outputTokens: 500 }, timestamp: iso() }
    ]);
    await t.indexer.scan('antigravity');
    expect(t.ledger.totals('antigravity', 0)).toMatchObject({ input: 11500, cached: 50500, output: 1500 });
  });
});

describe('ledger', () => {
  it('reports by day, project and model and compares with the period before', () => {
    const { ledger } = setup();
    const at = (daysAgo: number) => Date.now() - daysAgo * 24 * HOUR;
    const rec = (key: string, daysAgo: number, project: string, cost: number) =>
      ledger.record('claude', { key, atMs: at(daysAgo), model: 'm', project, input: 100, cacheRead: 0, cacheWrite: 0, output: 10, cost });
    rec('a', 0, '/x/app', 3);
    rec('b', 1, '/x/api', 1);
    rec('c', 8, '/x/app', 5);
    const r = ledger.report(7, Date.now());
    expect(r.daily).toHaveLength(7);
    expect(r.totals.costUsd).toBeCloseTo(4);
    expect(r.previousTotals.costUsd).toBeCloseTo(5);
    expect(r.byProject.map(p => [p.label, p.costUsd])).toEqual([['app', 3], ['api', 1]]);
    expect(r.rhythm.flat().reduce((a, b) => a + b)).toBe(220);
  });
});

describe('providers', () => {
  it('reads Claude windows and keeps per-model limits advisory', () => {
    const w = parseClaudeUsage({ five_hour: { utilization: 63, resets_at: '2026-01-01T10:00:00Z' }, seven_day: { utilization: 20, resets_at: null }, seven_day_opus: { utilization: 90 } });
    expect(w.map(x => [x.id, x.remainingPercent, Boolean(x.advisory)])).toEqual([
      ['claude-5h', 37, false],
      ['claude-7d', 80, false],
      ['claude-7d-opus', 10, true]
    ]);
  });

  it('never sends an expired login', () => {
    const home = tempDir();
    write(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 't', expiresAt: 1000 } }));
    expect(readLocalLogin(home, Date.now())).toMatchObject({ expired: true });
    const ctx = { homeDir: home, nowMs: Date.now(), claudeToken: null } as Parameters<typeof claudeProvider.read>[0];
    return expect(claudeProvider.read(ctx)).rejects.toThrow('过期');
  });

  it('understands every Codex shape', () => {
    const n = normalizeCodexRateLimits({ primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1_800_000_000 }, secondary: { used_percent: 90, window_minutes: 300 } }, 0);
    expect(n.windows.map(w => [w.label, w.remainingPercent, w.resetsAtMs])).toEqual([['5小时', 10, null], ['7天', 90, 1_800_000_000_000]]);
    expect(normalizeCodexRateLimits(null, 0).windows).toEqual([]);
  });

  it('groups Antigravity quota by pool', () => {
    const q = parseAntigravityQuota(
      { groups: [
        { groupId: 'g1', displayName: 'Gemini', buckets: [{ window: 'FIVE_HOUR', remainingFraction: 0.9 }] },
        { groupId: 'g2', displayName: 'Claude & GPT', buckets: [{ window: 'WEEKLY', remainingFraction: 0.35 }, { window: '5h', disabled: true }] }
      ] },
      { userStatus: { planStatus: { planInfo: { planName: 'Pro' } } } }
    );
    expect(q.planLabel).toBe('Pro');
    expect(q.windows.map(w => [w.pool, w.label, w.remainingPercent])).toEqual([
      ['Claude & GPT', '5小时', 0],
      ['Claude & GPT', '7天', 35],
      ['Gemini', '5小时', 90]
    ]);
    expect(inferWindowMinutes('gemini-weekly')).toBe(10080);
  });

  it('turns the DSH balance into a level and daily spending into usage', async () => {
    const home = tempDir();
    const day = iso().slice(0, 10);
    write(path.join(home, '.dsh', '.dshw-usage.json'), JSON.stringify({ lastBalance: 12.5, history: { [day]: 7.2 }, events: [{ day, tokens: 5000 }] }));
    const r = await dshProvider.read({ homeDir: home, nowMs: Date.now(), settings: { dshCeilingCny: 50 } } as Parameters<typeof dshProvider.read>[0]);
    expect(r!.windows[0].remainingPercent).toBe(25);
    expect(r!.usage![0]).toMatchObject({ input: 5000, cost: 1 });
  });

  it('refills a window once its reset time has passed', () => {
    const [w] = rollForward([win(5, { resetsAtMs: 100 })], 200);
    expect(w).toMatchObject({ remainingPercent: 100, resetsAtMs: null });
  });
});

describe('telemetry service', () => {
  function service(claude: Partial<QuotaProvider>) {
    const home = tempDir();
    const db = new Database(path.join(home, 'data'));
    onCleanup(() => db.close());
    const providers = silentProviders();
    providers.claude = { ...providers.claude, ...claude };
    return new TelemetryService(db, new SettingsStore(db), new SessionTracker(), { homeDir: home, providers });
  }

  it('keeps the last official reading instead of flipping to an estimate', async () => {
    let fail = false;
    const s = service({
      read: async ({ nowMs }) => {
        if (fail) throw new Error('offline');
        return { source: 'official', atMs: nowMs, planLabel: null, windows: [win(42)] };
      },
      fallback: ({ nowMs }) => ({ source: 'estimate', atMs: nowMs, planLabel: null, windows: [win(99)] })
    });
    await s.refresh('claude');
    fail = true;
    await s.refresh('claude');
    expect(s.snapshot('claude')).toMatchObject({ source: 'official', stale: true, error: 'offline', windows: [{ remainingPercent: 42 }] });
  });

  it('estimates when there was never an official reading', async () => {
    const s = service({ read: async () => null, fallback: claudeProvider.fallback });
    await s.refresh('claude');
    expect(s.snapshot('claude')).toMatchObject({ source: 'estimate', error: null });
  });

  it('shares one request between simultaneous refreshes', async () => {
    let calls = 0;
    const s = service({ read: async () => (calls++, new Promise(r => setTimeout(() => r(null), 20))) });
    await Promise.all([s.refresh('claude'), s.refresh('claude'), s.refreshAll()]);
    expect(calls).toBe(1);
  });
});

describe('sessions', () => {
  it('reports waiting, moving on and finishing exactly once', () => {
    let clock = Date.now();
    const log: string[] = [];
    const t = new SessionTracker(
      { waiting: () => log.push('waiting'), resumed: () => log.push('resumed'), turnDone: (_s, ms) => log.push(`done ${ms / 1000}s`) },
      () => clock
    );
    const say = (status: 'running' | 'waiting' | 'idle', origin: 'hook' | 'log' = 'hook') =>
      t.update({ agent: 'claude', id: 's', atMs: clock, status, origin, workspacePath: '/work/app' });
    say('running');
    clock += 30_000;
    say('waiting');
    say('waiting');
    expect(t.activity('claude')).toBe('waiting');
    clock += 10_000;
    say('running', 'log');
    clock += 20_000;
    say('idle');
    expect(log).toEqual(['waiting', 'resumed', 'done 60s']);
    expect(t.activity('claude')).toBe('idle');
  });

  it('does not announce anything while history is being read', () => {
    const log: string[] = [];
    const t = new SessionTracker({ waiting: () => log.push('w'), turnDone: () => log.push('d') });
    const old = Date.now() - 3 * HOUR;
    t.update({ agent: 'codex', id: 's', atMs: old, status: 'waiting', origin: 'log', workspacePath: '/a' });
    t.update({ agent: 'codex', id: 's', atMs: old + 1000, status: 'idle', origin: 'log', workspacePath: '/a' });
    expect(log).toEqual([]);
    expect(t.list()[0].status).toBe('idle');
  });

  it('matches a terminal by folder and never a browser tab', () => {
    const w = (hwnd: string, processName: string, title: string) => ({ hwnd, pid: 1, processName, title });
    const windows = [w('1', 'chrome', 'Claude — my-app'), w('2', 'WindowsTerminal', 'my-app'), w('3', 'Claude', 'Claude'), w('4', 'WindowsTerminal', 'htop')];
    expect(matchWindow(windows, 'claude', 'C:\\dev\\my-app')?.hwnd).toBe('2');
    expect(matchWindow(windows, 'claude', 'C:\\dev\\other')?.hwnd).toBe('3');
    expect(matchWindow(windows, 'codex', 'C:\\dev\\other')).toBeNull();
  });
});
