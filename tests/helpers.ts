import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import type { AgentId } from '../src/shared/agents';
import type { QuotaWindow } from '../src/shared/domain';
import type { QuotaProvider } from '../src/main/telemetry/providers/types';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

export function onCleanup(fn: () => unknown): void {
  cleanups.push(fn);
}

export function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flyout-test-'));
  onCleanup(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export function write(file: string, content: string | object[]): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : content.map(l => `${JSON.stringify(l)}\n`).join(''));
  return file;
}

export const HOUR = 3_600_000;

export function win(remaining: number, over: Partial<QuotaWindow> = {}): QuotaWindow {
  return { id: 'w', label: '5小时', windowMinutes: 300, remainingPercent: remaining, resetsAtMs: null, ...over };
}

/** Providers that never touch the network, for tests that need a whole service. */
export function silentProviders(windows: Partial<Record<AgentId, QuotaWindow[]>> = {}): Record<AgentId, QuotaProvider> {
  const make = (agent: AgentId): QuotaProvider => ({
    agent,
    activeEveryMs: HOUR,
    idleEveryMs: HOUR,
    read: async ({ nowMs }) =>
      windows[agent] ? { source: 'official', atMs: nowMs, planLabel: null, windows: windows[agent]! } : null
  });
  return { claude: make('claude'), codex: make('codex'), antigravity: make('antigravity'), dsh: make('dsh') };
}

export async function until<T>(probe: () => T | null | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 15));
  }
}
