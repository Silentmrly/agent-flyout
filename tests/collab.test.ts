import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WorkerId } from '../src/shared/agents';
import type { NewTask, TaskRun } from '../src/shared/domain';
import { BoardStore } from '../src/main/collab/board';
import { MAX_AUTO_TURNS, TaskEngine } from '../src/main/collab/engine';
import { LOCK_TTL_MS, WriteLocks } from '../src/main/collab/locks';
import { findOnPath, runCli, type RunRequest, type RunResult, type Runners } from '../src/main/collab/runners';
import { Database } from '../src/main/storage/database';
import { onCleanup, tempDir, until } from './helpers';

function setup(run: (agent: WorkerId, req: RunRequest) => Promise<RunResult> = async a => ({ reply: `${a} ok` })) {
  const home = tempDir();
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  const db = new Database(path.join(home, 'data'));
  onCleanup(() => db.close());
  const board = new BoardStore(db);
  const locks = new WriteLocks();
  const calls: Array<{ agent: WorkerId; req: RunRequest }> = [];
  const runners = Object.fromEntries(
    (['claude', 'codex', 'antigravity'] as const).map(a => [a, (req: RunRequest) => (calls.push({ agent: a, req }), run(a, req))])
  ) as Runners;
  const finished: TaskRun[] = [];
  const order: WorkerId[] = ['codex', 'claude', 'antigravity'];
  const engine = new TaskEngine(
    board,
    locks,
    runners,
    {
      route: exclude => order.find(a => !exclude.includes(a)) ?? null,
      failover: () => true,
      finished: r => finished.push(r)
    },
    home
  );
  const workspaceId = board.resolve(project).id;
  const submit = (over: Partial<NewTask> = {}) =>
    engine.submit({ workspaceId, target: 'claude', mode: 'advise', content: '看看', attachDiff: false, ...over });
  return { home, project, db, board, locks, engine, calls, finished, workspaceId, submit };
}

const pending = (req: RunRequest) =>
  new Promise<RunResult>((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('已中止'))));

describe('tasks', () => {
  it('asks all agents at once and collects the answers in one thread', async () => {
    let atOnce = 0;
    let peak = 0;
    const t = setup(async a => {
      peak = Math.max(peak, ++atOnce);
      await new Promise(r => setTimeout(r, 20));
      atOnce--;
      return { reply: `答案 ${a}` };
    });
    const { threadId } = t.submit({ target: 'all' });
    expect(t.board.threads()[0].status).toBe('running');
    await until(() => t.finished.length === 3);
    expect(peak).toBe(3);
    const d = t.board.thread(threadId)!;
    expect(d.messages.map(m => m.sender).sort()).toEqual(['antigravity', 'claude', 'codex', 'user']);
    expect(d.summary).toMatchObject({ status: 'open', participants: ['user', 'claude', 'codex', 'antigravity'] });
  });

  it('includes the discussion so far in a follow-up', async () => {
    const t = setup();
    const { threadId } = t.submit({ content: '第一个问题' });
    await until(() => t.finished.length === 1);
    t.submit({ threadId, target: 'codex', content: '你怎么看' });
    await until(() => t.finished.length === 2);
    expect(t.calls[1].req.prompt).toContain('第一个问题');
    expect(t.calls[1].req.prompt).toContain('claude ok');
    expect(t.calls[1].req.prompt).toContain('只读任务');
  });

  it('routes an automatic task and hands over when a limit is hit', async () => {
    const t = setup(async a => {
      if (a === 'codex') throw new Error('You have hit your usage limit');
      return { reply: 'ok' };
    });
    const { threadId } = t.submit({ target: 'auto' });
    await until(() => t.finished.length === 1);
    expect(t.calls.map(c => c.agent)).toEqual(['codex', 'claude']);
    expect(t.board.thread(threadId)!.runs.map(r => r.status)).toEqual(['failed', 'done']);
  });

  it('does not hand over an ordinary failure, but can retry it', async () => {
    let bad = true;
    const t = setup(async () => {
      if (bad) throw new Error('syntax error');
      return { reply: 'ok' };
    });
    const { threadId } = t.submit({ target: 'auto' });
    await until(() => t.finished.length === 1);
    expect(t.calls).toHaveLength(1);
    expect(t.board.threads()[0].status).toBe('failed');
    bad = false;
    expect(t.engine.retry(t.finished[0].id)).toBe(true);
    await until(() => t.finished.length === 2);
    expect(t.board.thread(threadId)!.summary.status).toBe('open');
  });

  it('stops one run, all runs, and queued ones', async () => {
    const t = setup((_a, req) => pending(req));
    t.submit();
    t.submit();
    t.submit();
    expect(t.engine.activeRuns().map(r => r.status).sort()).toEqual(['queued', 'running', 'running']);
    expect(t.engine.abortAll()).toBe(3);
    await until(() => t.engine.activeRuns().length === 0);
    expect(t.calls).toHaveLength(2);
    expect(t.board.threads().map(x => x.status)).toEqual(['failed', 'failed', 'failed']);
  });

  it('closes runs that were cut off by a restart', () => {
    const t = setup((_a, req) => pending(req));
    const { threadId } = t.submit();
    new TaskEngine(t.board, t.locks, {} as Runners, { route: () => null, failover: () => false }, t.home);
    expect(t.board.thread(threadId)!.runs[0].status).toBe('aborted');
    t.engine.abortAll();
  });

  it('removes secrets before storing or forwarding', async () => {
    const t = setup();
    const { threadId } = t.submit({ content: `key sk-ant-${'a'.repeat(30)}` });
    await until(() => t.finished.length === 1);
    expect(t.board.thread(threadId)!.messages[0]).toMatchObject({ redactedCount: 1 });
    expect(t.calls[0].req.prompt).not.toContain('sk-ant-');
  });
});

describe('writing', () => {
  it('holds the lock while writing, and lets a second writer only read', async () => {
    let release = () => {};
    const t = setup(a => (a === 'claude' ? new Promise(r => (release = () => r({ reply: 'ok' }))) : Promise.resolve({ reply: 'ok' })));
    t.submit({ mode: 'write' });
    expect(t.locks.list()).toMatchObject([{ holder: 'claude' }]);
    t.submit({ mode: 'write', target: 'codex' });
    await until(() => t.finished.length === 1);
    expect(t.calls.map(c => c.req.mode)).toEqual(['write', 'advise']);
    release();
    await until(() => t.finished.length === 2);
    expect(t.locks.list()).toEqual([]);
  });

  it('refuses to let several agents write, or to write nowhere in particular', async () => {
    const t = setup();
    expect(() => t.submit({ mode: 'write', target: 'all' })).toThrow('一次只能');
    t.submit({ mode: 'write', workspaceId: '#global' });
    await until(() => t.finished.length === 1);
    expect(t.calls[0].req.mode).toBe('advise');
  });

  it('expires abandoned locks, but not those of our own runs', () => {
    let clock = 0;
    const locks = new WriteLocks(LOCK_TTL_MS, () => clock);
    locks.acquire('/a', 'codex');
    locks.acquire('/b', 'codex', true);
    expect(locks.acquire('/A', 'claude')).toEqual({ ok: false, holder: 'codex' });
    expect(locks.release('/a', 'claude').ok).toBe(false);
    clock = LOCK_TTL_MS + 1;
    expect(locks.acquire('/a', 'claude').ok).toBe(true);
    expect(locks.acquire('/b', 'claude').ok).toBe(false);
    locks.force('/b');
    expect(locks.acquire('/b', 'claude').ok).toBe(true);
  });
});

describe('agents waking agents', () => {
  const post = (t: ReturnType<typeof setup>, sender: WorkerId, target: WorkerId, threadId?: string) =>
    t.engine.postFromAgent({ sender, target, workspace: t.project, content: 'ping', wantsReply: true, threadId });

  it('pauses after the allowed rounds and continues when a person agrees', async () => {
    const t = setup();
    const first = post(t, 'claude', 'codex');
    const { threadId } = first.message;
    const results = [first.held, post(t, 'codex', 'claude', threadId).held, post(t, 'claude', 'codex', threadId).held];
    expect(results).toEqual([false, false, true]);
    expect(MAX_AUTO_TURNS).toBe(2);
    await until(() => t.finished.length === 2);
    expect(t.board.thread(threadId)!.summary.status).toBe('held');

    expect(t.engine.resume(threadId)).toBe(true);
    await until(() => t.finished.length === 3);
    expect(t.board.thread(threadId)!.summary.status).toBe('open');
    expect(post(t, 'codex', 'claude', threadId).held).toBe(false);
  });

  it('considers the question settled when the person answers instead of agreeing', async () => {
    const t = setup();
    const { threadId } = post(t, 'claude', 'codex').message;
    post(t, 'codex', 'claude', threadId);
    post(t, 'claude', 'codex', threadId);
    await until(() => t.finished.length === 2);
    t.submit({ threadId, target: 'claude' });
    await until(() => t.finished.length === 3);
    expect(t.board.thread(threadId)!.summary.status).toBe('open');
    expect(t.engine.resume(threadId)).toBe(false);
  });

  it('counts messages sent from inside a run even if the agent does not name the thread', async () => {
    const t = setup((_a, req) => pending(req));
    const { threadId } = t.submit();
    expect(post(t, 'claude', 'codex').message).toMatchObject({ threadId, autoTurn: 1 });
    expect(post(t, 'codex', 'claude').message).toMatchObject({ threadId, autoTurn: 2 });
    expect(post(t, 'claude', 'codex').held).toBe(true);
    t.engine.abortAll();
  });

  it('limits wake-ups even when every message opens a new thread', async () => {
    const t = setup();
    const held = Array.from({ length: 8 }, () => post(t, 'claude', 'codex').held);
    expect(held.filter(Boolean)).toHaveLength(2);
    await until(() => t.finished.length === 6);
  });
});

describe('command line runner', () => {
  const req = (over: Partial<RunRequest> = {}): RunRequest => ({
    prompt: 'hello "quoted" & $PATH',
    cwd: process.cwd(),
    mode: 'advise',
    signal: new AbortController().signal,
    onOutput: () => undefined,
    ...over
  });

  it('passes the prompt through stdin untouched and streams the output', async () => {
    let live = '';
    const r = await runCli(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], req({ onOutput: c => (live += c) }));
    expect(r.reply).toBe('hello "quoted" & $PATH');
    expect(live).toBe(r.reply);
  });

  it('reports the error text, and stops when asked', async () => {
    await expect(runCli(process.execPath, ['-e', 'console.error("limit reached"); process.exit(3)'], req())).rejects.toThrow('limit reached');
    const ctrl = new AbortController();
    const p = runCli(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], req({ signal: ctrl.signal }));
    ctrl.abort();
    await expect(p).rejects.toThrow('已中止');
    await expect(runCli('/no/such/program', [], req())).rejects.toThrow('启动失败');
  });

  it('prefers a real .exe over the npm shim and skips the Store app', () => {
    const dir = tempDir();
    for (const f of ['WindowsApps/claude.exe', 'npm/claude.cmd', 'bin/claude.exe']) {
      fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), '');
    }
    const find = (...d: string[]) => findOnPath('claude', { PATH: d.map(x => path.join(dir, x)).join(';') }, 'win32');
    expect(find('WindowsApps', 'npm', 'bin')).toBe(path.join(dir, 'bin', 'claude.exe'));
    expect(find('WindowsApps', 'npm')).toBe(path.join(dir, 'npm', 'claude.cmd'));
    expect(find('WindowsApps')).toBeNull();
  });
});
