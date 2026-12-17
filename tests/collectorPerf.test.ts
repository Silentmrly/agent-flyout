import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { JsonlTailCache } from '../src/main/collectors/jsonlTail';
import { collectClaudeSnapshot, resetClaudeRemoteUsageCache, scanClaudeLocalLogs } from '../src/main/collectors/claude';
import { collectCodexSnapshot, resetCodexLiveCache, scanCodexLocalSessions } from '../src/main/collectors/codex';
import { CollectorOrchestrator, type AgentCollectors } from '../src/main/collectors/orchestrator';
import { AppDatabase, capMessagesPerChannel } from '../src/main/storage/db';
import type { AgentQuotaSnapshot, CollabMessage, QuotaWindow } from '../src/shared/types';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function statOf(p: string) {
  const st = fs.statSync(p);
  return { size: st.size, mtimeMs: st.mtimeMs };
}

describe('JsonlTailCache', () => {
  it('reads only appended lines, waits for half-written rows, restarts after truncation', () => {
    const dir = tmpDir('af-tail-');
    const file = path.join(dir, 'log.jsonl');
    let rowsSeen = 0;
    const cache = new JsonlTailCache<{ ids: string[] }>(
      () => ({ ids: [] }),
      (state, row) => {
        rowsSeen++;
        state.ids.push(String(row.id));
      }
    );

    fs.writeFileSync(file, '{"id":"a"}\n{"id":"b"}\n');
    expect(cache.read(file, statOf(file)).ids).toEqual(['a', 'b']);
    expect(rowsSeen).toBe(2);

    // unchanged file: no parsing at all
    cache.read(file, statOf(file));
    expect(rowsSeen).toBe(2);

    // half-written tail (with a multi-byte char) is not consumed yet
    fs.appendFileSync(file, '{"id":"c"}\n{"id":"d-中');
    expect(cache.read(file, statOf(file)).ids).toEqual(['a', 'b', 'c']);
    expect(rowsSeen).toBe(3);

    // once the row is finished it is picked up exactly once
    fs.appendFileSync(file, '文"}\n');
    expect(cache.read(file, statOf(file)).ids).toEqual(['a', 'b', 'c', 'd-中文']);
    expect(rowsSeen).toBe(4);

    // a complete last row without trailing newline counts (tests and some writers do this)
    fs.appendFileSync(file, '{"id":"e"}');
    expect(cache.read(file, statOf(file)).ids).toEqual(['a', 'b', 'c', 'd-中文', 'e']);

    // file replaced by a shorter one: state is rebuilt from scratch
    fs.writeFileSync(file, '{"id":"z"}\n');
    expect(cache.read(file, statOf(file)).ids).toEqual(['z']);

    cache.retainOnly(new Set());
    expect(cache.size).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('Claude and Codex scans stay correct as session logs grow', () => {
    const home = tmpDir('af-grow-');
    const now = Date.now();
    const claudeDir = path.join(home, '.claude', 'projects', 'C--proj');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeLog = path.join(claudeDir, 's.jsonl');
    const claudeRow = (id: string, out: number, offset: number) =>
      JSON.stringify({
        timestamp: new Date(now - offset).toISOString(),
        message: { id, model: 'claude-sonnet-4', usage: { input_tokens: 10, output_tokens: out } }
      }) + '\n';
    fs.writeFileSync(claudeLog, claudeRow('m1', 5, 9000));
    let today = scanClaudeLocalLogs(home, now).dailyStats.at(-1)!;
    expect(today.outputTokens).toBe(5);
    // m1 streams a bigger chunk, m2 arrives
    fs.appendFileSync(claudeLog, claudeRow('m1', 50, 8000) + claudeRow('m2', 7, 7000));
    today = scanClaudeLocalLogs(home, now).dailyStats.at(-1)!;
    expect(today.outputTokens).toBe(57);
    expect(today.inputTokens).toBe(20);

    const codexDir = path.join(home, '.codex', 'sessions', '2026');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexLog = path.join(codexDir, 'r.jsonl');
    const tok = (input: number, cached: number, out: number, offset: number) =>
      JSON.stringify({
        timestamp: new Date(now - offset).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: out } }
        }
      }) + '\n';
    fs.writeFileSync(codexLog, tok(1000, 400, 100, 9000));
    let codexToday = scanCodexLocalSessions(home, now).dailyStats.at(-1)!;
    expect(codexToday.outputTokens).toBe(100);
    // cumulative counters continue across the incremental read boundary
    fs.appendFileSync(
      codexLog,
      tok(2500, 1400, 350, 8000) +
        JSON.stringify({ timestamp: new Date(now - 1000).toISOString(), type: 'event_msg', payload: { type: 'exec_approval_request' } }) +
        '\n'
    );
    const res = scanCodexLocalSessions(home, now);
    codexToday = res.dailyStats.at(-1)!;
    expect(codexToday.cachedInputTokens).toBe(1400);
    expect(codexToday.inputTokens).toBe(1100);
    expect(codexToday.outputTokens).toBe(350);
    expect(res.latestApprovalPending).toBe(true);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('remote quota throttling', () => {
  const win = (id: string, used: number): QuotaWindow => ({
    id,
    label: id,
    windowMinutes: 300,
    remainingPercent: 100 - used,
    usedPercent: used,
    resetsAtMs: null,
    source: 'official'
  });

  it('Claude: one usage call per interval, and a failed call keeps the last official numbers', async () => {
    resetClaudeRemoteUsageCache();
    const home = tmpDir('af-claude-remote-');
    let calls = 0;
    let fail = false;
    const fetchOfficialUsage = async () => {
      calls++;
      return fail ? null : [win('claude-5h', 30)];
    };
    const t0 = Date.now();
    const opts = { homeDir: home, oauthToken: 'tok', fetchOfficialUsage, remoteMinIntervalMs: 60_000 };
    const a = await collectClaudeSnapshot({ ...opts, nowMs: t0 });
    const b = await collectClaudeSnapshot({ ...opts, nowMs: t0 + 5_000 });
    expect(calls).toBe(1);
    expect(a.snapshot.dataSource).toBe('official');
    expect(b.snapshot.dataSource).toBe('official');

    fail = true;
    const c = await collectClaudeSnapshot({ ...opts, nowMs: t0 + 61_000 });
    expect(calls).toBe(2);
    expect(c.snapshot.dataSource).toBe('official');
    expect(c.snapshot.windows[0].usedPercent).toBe(30);

    // after 15 minutes without a good answer, fall back to the local estimate
    const d = await collectClaudeSnapshot({ ...opts, nowMs: t0 + 16 * 60_000 });
    expect(d.snapshot.dataSource).toBe('local_estimate');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('Codex: does not spawn app-server on every refresh', async () => {
    resetCodexLiveCache();
    const home = tmpDir('af-codex-remote-');
    const fakeExe = path.join(home, 'codex.exe');
    fs.writeFileSync(fakeExe, '');
    let spawns = 0;
    const fetchLiveRateLimits = async () => {
      spawns++;
      return { ok: true, planLabel: 'Codex pro', windows: [win('codex-primary-300', 12)] };
    };
    const t0 = Date.now();
    const opts = { homeDir: home, codexExePath: fakeExe, fetchLiveRateLimits, liveMinIntervalMs: 60_000 };
    const [a, b] = await Promise.all([
      collectCodexSnapshot({ ...opts, nowMs: t0 }),
      collectCodexSnapshot({ ...opts, nowMs: t0 })
    ]);
    const c = await collectCodexSnapshot({ ...opts, nowMs: t0 + 10_000 });
    expect(spawns).toBe(1);
    for (const r of [a, b, c]) {
      expect(r.snapshot.dataSource).toBe('official');
      expect(r.snapshot.planLabel).toBe('Codex pro');
    }
    await collectCodexSnapshot({ ...opts, nowMs: t0 + 61_000 });
    expect(spawns).toBe(2);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

function fakeSnapshot(agent: 'claude' | 'codex', bottleneck: number): AgentQuotaSnapshot {
  return {
    agent,
    displayName: agent === 'claude' ? 'Claude' : 'Codex',
    enabled: true,
    planLabel: null,
    bottleneckPercent: bottleneck,
    windows: [],
    activityState: 'idle',
    lastUpdatedMs: Date.now(),
    dataSource: 'official',
    todayStats: { date: '2026-12-17', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    sevenDayStats: [],
    sevenDayTotalTokens: 0,
    sevenDayTotalCostUsd: 0
  };
}

describe('CollectorOrchestrator', () => {
  function setup(overrides: Partial<AgentCollectors>) {
    const dir = tmpDir('af-orch-');
    const db = new AppDatabase(dir);
    db.updateSettings({ enabledAgents: { claude: true, codex: true, antigravity: false, dsh: false } });
    const base: AgentCollectors = {
      claude: async () => ({ snapshot: fakeSnapshot('claude', 80), recentWorkspaces: [] }),
      codex: async () => ({ snapshot: fakeSnapshot('codex', 80), recentWorkspaces: [] }),
      antigravity: async () => {
        throw new Error('disabled agent must not be collected');
      },
      dsh: () => {
        throw new Error('disabled agent must not be collected');
      }
    };
    const orch = new CollectorOrchestrator(db, { ...base, ...overrides });
    return { orch, db, dir };
  }

  it('folds overlapping refreshes into one follow-up run and skips disabled agents', async () => {
    let calls = 0;
    let release: () => void = () => {};
    const { orch, db, dir } = setup({
      codex: async () => {
        calls++;
        if (calls === 1) await new Promise<void>(r => (release = r));
        return { snapshot: fakeSnapshot('codex', 80), recentWorkspaces: [] };
      }
    });
    const p1 = orch.refreshAgent('codex');
    const p2 = orch.refreshAgent('codex');
    const p3 = orch.refreshAgent('codex');
    // collectors start after a yield, so wait until the first run is actually blocked
    while (calls === 0) await new Promise<void>(r => setImmediate(r));
    release();
    await Promise.all([p1, p2, p3]);
    expect(calls).toBe(2);

    await orch.refreshAll(); // antigravity/dsh collectors would throw if called
    expect(orch.getSnapshots().antigravity.enabled).toBe(false);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a failing collector keeps the last good numbers and reports the error', async () => {
    let broken = false;
    const { orch, db, dir } = setup({
      claude: async () => {
        if (broken) throw new Error('EBUSY: resource busy');
        return { snapshot: fakeSnapshot('claude', 64), recentWorkspaces: [] };
      }
    });
    await orch.refreshAgent('claude');
    broken = true;
    await orch.refreshAgent('claude');
    const snap = orch.getSnapshots().claude;
    expect(snap.bottleneckPercent).toBe(64);
    expect(snap.error).toMatch('采集失败');
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('low-quota alert fires once per dip, not on every refresh after dismissal', async () => {
    let pct = 10;
    const { orch, db, dir } = setup({
      claude: async () => ({ snapshot: fakeSnapshot('claude', pct), recentWorkspaces: [] })
    });
    await orch.refreshAgent('claude');
    expect(orch.getActiveAlert()?.kind).toBe('low_quota');
    orch.dismissAlert();
    await orch.refreshAgent('claude');
    expect(orch.getActiveAlert()).toBeNull();
    pct = 50; // recovered
    await orch.refreshAgent('claude');
    pct = 8; // new dip
    await orch.refreshAgent('claude');
    expect(orch.getActiveAlert()?.kind).toBe('low_quota');
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the hook session map bounded', () => {
    const { orch, db, dir } = setup({});
    for (let i = 0; i < 200; i++) {
      orch.handleHookEvent({ agent: 'claude', event: 'running', sessionId: `s-${i}` });
    }
    expect(orch.getSessions().length).toBeLessThanOrEqual(12);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((orch as any).sessions.size).toBeLessThanOrEqual(60);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('message history per channel', () => {
  const msg = (id: number, channelId: string): CollabMessage => ({
    id: `m${id}`,
    channelId,
    sender: 'claude',
    targetAgent: null,
    kind: 'chat',
    content: 'x',
    redactedCount: 0,
    requestReply: false,
    allowWrite: false,
    autoTurnCount: 0,
    status: 'delivered',
    createdAtMs: 1_000 + id,
    chainId: `c${id}`
  });

  it('caps per channel instead of globally', () => {
    const list = [msg(1, '#quiet'), ...Array.from({ length: 10 }, (_, i) => msg(i + 2, '#busy'))];
    const capped = capMessagesPerChannel(list, 3);
    expect(capped.map(m => m.id)).toEqual(['m1', 'm9', 'm10', 'm11']);
  });

  it('a busy channel no longer pushes a quiet channel out of the store', () => {
    const dir = tmpDir('af-db-');
    const db = new AppDatabase(dir);
    db.ensureChannel('#quiet', '#quiet', null);
    db.ensureChannel('#busy', '#busy', null);
    db.appendMessage(msg(0, '#quiet'));
    for (let i = 1; i <= 650; i++) db.appendMessage(msg(i, '#busy'));
    expect(db.listMessages('#quiet')).toHaveLength(1);
    expect(db.listMessages('#busy', 1000).length).toBeLessThanOrEqual(300);
    db.close();

    const reopened = new AppDatabase(dir);
    expect(reopened.listMessages('#quiet')).toHaveLength(1);
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
