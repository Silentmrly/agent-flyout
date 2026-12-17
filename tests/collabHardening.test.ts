import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../src/main/storage/db';
import { CollectorOrchestrator } from '../src/main/collectors/orchestrator';
import { CollabStore } from '../src/main/hub/collabStore';
import {
  WakeDispatcher,
  buildCliInvocation,
  pickClaudeCliCandidate,
  type WakeRunner
} from '../src/main/hub/wakeDispatcher';
import { LocalHubServer } from '../src/main/hub/httpServer';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startHub(runnerFactory: (post: (body: Record<string, unknown>) => Promise<Response>) => WakeRunner) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-harden-'));
  const db = new AppDatabase(tmp);
  const orchestrator = new CollectorOrchestrator(db);
  const store = new CollabStore(db);
  let hubInfo: { port: number; token: string } | null = null;
  const post = (body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${hubInfo!.port}/api/board/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hubInfo!.token}` },
      body: JSON.stringify(body)
    });
  const dispatcher = new WakeDispatcher(store, runnerFactory(post));
  const hub = new LocalHubServer(tmp, orchestrator, store, dispatcher);
  await hub.start(0);
  hubInfo = JSON.parse(fs.readFileSync(path.join(tmp, 'hub.json'), 'utf8'));
  cleanups.push(async () => {
    await hub.stop();
    orchestrator.stop();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, store, dispatcher, post };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await new Promise(r => setTimeout(r, 20));
  }
}

describe('Collab hub hardening', () => {
  it('trips the 2-turn circuit breaker on an agent loop driven through the MCP HTTP API', async () => {
    const calls: string[] = [];
    const { store, dispatcher, tmp } = await startHub(post => {
      // Each woken agent immediately asks the other one for a reply, exactly as an
      // agent using board_post_message would (no autoTurnCount, no chainId).
      const bounce = async (self: string, other: string) => {
        calls.push(self);
        if (calls.length > 6) return 'guard: loop was not stopped';
        await post({ sender: self, targetAgent: other, content: `${self} 继续追问`, requestReply: true });
        return `${self} 已回复`;
      };
      return {
        wakeCodex: () => bounce('codex', 'claude'),
        wakeClaude: async () => ({ mode: 'cli', reply: await bounce('claude', 'codex') }),
        wakeAntigravity: () => bounce('antigravity', 'codex')
      };
    });

    const m1 = store.postMessage({
      channel: '#global',
      sender: 'user',
      targetAgent: 'codex',
      content: '审查这段代码',
      requestReply: true
    });
    await dispatcher.dispatch(m1, tmp);

    await waitFor(() => store.listMessages('#global', 100).some(m => m.status === 'paused_circuit_breaker'));
    await waitFor(() => !dispatcher.hasActiveWakes());

    expect(calls).toEqual(['codex', 'claude']);
    const paused = store.listMessages('#global', 100).find(m => m.status === 'paused_circuit_breaker')!;
    expect(paused.sender).toBe('claude');
    expect(paused.chainId).toBe(m1.chainId);
  });

  it('derives the turn count from the chain instead of trusting the caller', async () => {
    const { store, post } = await startHub(() => ({
      wakeCodex: async () => 'x',
      wakeClaude: async () => ({ mode: 'cli', reply: 'x' }),
      wakeAntigravity: async () => 'x'
    }));
    const seed = store.postMessage({ channel: '#global', sender: 'claude', content: 'seed', autoTurnCount: 2 });

    const res = await post({
      sender: 'codex',
      targetAgent: 'claude',
      content: '再来一轮',
      requestReply: true,
      chainId: seed.chainId,
      autoTurnCount: 0
    });
    const { message } = await res.json();
    expect(message.autoTurnCount).toBe(2);
    await waitFor(() => store.listMessages('#global', 20).find(m => m.id === message.id)?.status === 'paused_circuit_breaker');
  });

  it('rejects user/system impersonation and never lets an agent grant write access', async () => {
    const { store, post } = await startHub(() => ({
      wakeCodex: async () => 'x',
      wakeClaude: async () => ({ mode: 'cli', reply: 'x' }),
      wakeAntigravity: async () => 'x'
    }));

    for (const sender of ['user', 'system', 'dsh', undefined]) {
      const res = await post({ sender, content: 'hi', targetAgent: 'codex', requestReply: true });
      expect(res.status).toBe(400);
    }

    const res = await post({ sender: 'codex', content: '请直接改代码', allowWrite: true, kind: 'system' });
    expect(res.status).toBe(200);
    const { message } = await res.json();
    expect(message.allowWrite).toBe(false);
    expect(message.kind).toBe('chat');
    expect(store.listMessages('#global', 10).every(m => m.sender !== 'user')).toBe(true);
  });

  it('keeps a write lock the agent already held before being woken', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-lockkeep-'));
    const db = new AppDatabase(tmp);
    const store = new CollabStore(db);
    const dispatcher = new WakeDispatcher(store, {
      wakeCodex: async () => 'done',
      wakeClaude: async () => ({ mode: 'cli', reply: 'done' }),
      wakeAntigravity: async () => 'done'
    });
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    expect(store.acquireWriteLock(tmp, 'codex').ok).toBe(true);
    const msg = store.postMessage({ sender: 'user', targetAgent: 'codex', content: '改一下', requestReply: true, allowWrite: true });
    await dispatcher.dispatch(msg, tmp);
    expect(store.getWriteLockHolder(tmp)).toBe('codex');

    store.releaseWriteLock(tmp, 'codex');
    const msg2 = store.postMessage({ sender: 'user', targetAgent: 'codex', content: '再改', requestReply: true, allowWrite: true });
    await dispatcher.dispatch(msg2, tmp);
    expect(store.getWriteLockHolder(tmp)).toBeNull();
  });

  it('marks the original message aborted on emergency stop', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-abort-'));
    const db = new AppDatabase(tmp);
    const store = new CollabStore(db);
    const dispatcher = new WakeDispatcher(store, {
      wakeCodex: ({ signal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))),
      wakeClaude: async () => ({ mode: 'cli', reply: 'x' }),
      wakeAntigravity: async () => 'x'
    });
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const msg = store.postMessage({ sender: 'user', targetAgent: 'codex', content: '长任务', requestReply: true });
    const running = dispatcher.dispatch(msg, tmp);
    await waitFor(() => dispatcher.hasActiveWakes());
    expect(dispatcher.abortAllWakes()).toBe(1);
    await running;
    expect(store.listMessages('#global', 20).find(m => m.id === msg.id)?.status).toBe('aborted');
  });
});

describe('Claude CLI resolution on Windows', () => {
  it('skips the extensionless npm shim and prefers .exe', () => {
    const exists = () => true;
    const npmOnly = 'C:\\Users\\me\\AppData\\Roaming\\npm\\claude\r\nC:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd\r\n';
    expect(pickClaudeCliCandidate(npmOnly, 'win32', exists)).toBe('C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd');

    const both = `${npmOnly}C:\\Users\\me\\.local\\bin\\claude.exe\r\n`;
    expect(pickClaudeCliCandidate(both, 'win32', exists)).toBe('C:\\Users\\me\\.local\\bin\\claude.exe');

    const store = 'C:\\Program Files\\WindowsApps\\Claude_1.0.0_x64__abc\\claude.exe\r\n';
    expect(pickClaudeCliCandidate(store, 'win32', exists)).toBeNull();

    expect(pickClaudeCliCandidate('/usr/local/bin/claude\n', 'linux', exists)).toBe('/usr/local/bin/claude');
  });

  it('only uses a shell for .cmd/.bat shims and keeps the prompt out of the arguments', () => {
    const cmd = buildCliInvocation('C:\\Users\\Jo Doe\\npm\\claude.cmd', ['-p', '--permission-mode', 'plan'], 'win32');
    expect(cmd).toEqual({
      command: '"C:\\Users\\Jo Doe\\npm\\claude.cmd"',
      args: ['-p', '--permission-mode', 'plan'],
      shell: true
    });
    expect(buildCliInvocation('C:\\bin\\codex.exe', ['exec', '-'], 'win32').shell).toBe(false);
    expect(buildCliInvocation('/usr/bin/claude', ['-p'], 'linux').shell).toBe(false);
  });
});
