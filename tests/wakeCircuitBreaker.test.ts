import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppDatabase } from '../src/main/storage/db';
import { CollabStore } from '../src/main/hub/collabStore';
import { WakeDispatcher, type WakeRunner } from '../src/main/hub/wakeDispatcher';

describe('WakeDispatcher Read-Only Default, Write Mutex & 2-Turn Circuit Breaker', () => {
  it('defaults to read-only advisor mode and halts automatic agent loops after 2 turns', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-wake-'));
    const db = new AppDatabase(tmp);
    const store = new CollabStore(db);
    const observedFlags: boolean[] = [];

    const mockRunner: WakeRunner = {
      async wakeCodex({ allowWrite }) {
        observedFlags.push(allowWrite);
        return 'Codex 只读审查意见';
      },
      async wakeAntigravity({ allowWrite }) {
        observedFlags.push(allowWrite);
        return 'AGY 只读反馈';
      },
      async wakeClaude({ allowWrite }) {
        observedFlags.push(allowWrite);
        return { mode: 'cli', reply: 'Claude 只读意见' };
      }
    };

    const dispatcher = new WakeDispatcher(store, mockRunner);

    // Turn 1: user -> codex (autoTurnCount becomes 1)
    const m1 = store.postMessage({
      channel: '#global',
      sender: 'user',
      targetAgent: 'codex',
      content: '审查这段代码',
      requestReply: true,
      allowWrite: false
    });
    await dispatcher.dispatch(m1, tmp);
    expect(observedFlags).toEqual([false]);

    // Turn 2: codex -> claude (autoTurnCount 1 -> 2, allowed)
    const m2 = store.postMessage({
      channel: '#global',
      sender: 'codex',
      targetAgent: 'claude',
      content: '请补充边界检查',
      requestReply: true,
      allowWrite: false,
      autoTurnCount: 1,
      chainId: m1.chainId
    });
    await dispatcher.dispatch(m2, tmp);
    expect(observedFlags).toEqual([false, false]);

    // Turn 3: claude -> codex (autoTurnCount 2 -> 3, MUST trip circuit breaker!)
    const m3 = store.postMessage({
      channel: '#global',
      sender: 'claude',
      targetAgent: 'codex',
      content: '继续第3轮自动追问',
      requestReply: true,
      allowWrite: false,
      autoTurnCount: 2,
      chainId: m1.chainId
    });
    await dispatcher.dispatch(m3, tmp);
    expect(observedFlags).toHaveLength(2); // did NOT invoke runner a 3rd time

    const msgs = store.listMessages('#global', 20);
    const paused = msgs.find(m => m.id === m3.id);
    expect(paused?.status).toBe('paused_circuit_breaker');

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('enforces directory write mutex lock between agents', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-lock-'));
    const db = new AppDatabase(tmp);
    const store = new CollabStore(db);

    const first = store.acquireWriteLock(tmp, 'codex');
    expect(first.ok).toBe(true);

    const conflict = store.acquireWriteLock(tmp, 'antigravity');
    expect(conflict.ok).toBe(false);
    expect(conflict.holder).toBe('codex');

    expect(store.releaseWriteLock(tmp, 'antigravity').ok).toBe(false);
    expect(store.releaseWriteLock(tmp, 'codex').ok).toBe(true);
    expect(store.acquireWriteLock(tmp, 'antigravity').ok).toBe(true);

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
