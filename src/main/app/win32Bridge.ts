import path from 'node:path';
import readline from 'node:readline';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { DesktopWindow } from '../../shared/domain';

const POLL_MS = 2500;
const ANSWER_WITHIN_MS = 4500;

export interface DesktopSnapshot {
  fullscreen: boolean;
  windows: DesktopWindow[];
}

/** Long-lived PowerShell helper for the few Win32 calls Electron has no API for. Does nothing elsewhere. */
export class Win32Bridge {
  private proc: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private readonly pending = new Map<number, (data: unknown) => void>();
  private seq = 0;
  private failures = 0;
  private stopped = false;
  private paused = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly script: string,
    private readonly onSnapshot: (s: DesktopSnapshot) => void
  ) {}

  start(): void {
    if (process.platform !== 'win32') return;
    this.spawn();
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    setTimeout(() => void this.poll(), 400);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.proc?.kill();
  }

  setPaused(flag: boolean): void {
    this.paused = flag;
  }

  private spawn(): void {
    if (this.stopped) return;
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.normalize(this.script), '-Action', 'daemon', '-OwnPid', String(process.pid)],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
    );
    this.proc = proc;
    proc.stdin.on('error', () => undefined);
    readline.createInterface({ input: proc.stdout }).on('line', line => {
      try {
        const msg = JSON.parse(line) as { id?: number; data?: unknown };
        if (typeof msg.id === 'number') this.settle(msg.id, msg.data ?? null);
        this.failures = 0;
      } catch {
        // PowerShell chatter
      }
    });
    let gone = false;
    const onGone = () => {
      if (gone) return;
      gone = true;
      this.proc = null;
      for (const id of [...this.pending.keys()]) this.settle(id, null);
      this.failures += 1;
      if (!this.stopped) setTimeout(() => this.spawn(), Math.min(60_000, 2000 * 2 ** (this.failures - 1)));
    };
    proc.on('error', onGone);
    proc.on('exit', onGone);
  }

  private settle(id: number, data: unknown): void {
    const resolve = this.pending.get(id);
    this.pending.delete(id);
    resolve?.(data);
  }

  private send(action: 'snapshot' | 'focus' | 'makePopup', hwnd = ''): Promise<unknown> {
    const { proc } = this;
    if (!proc?.stdin.writable) return Promise.resolve(null);
    const id = ++this.seq;
    return new Promise(resolve => {
      const timer = setTimeout(() => this.settle(id, null), ANSWER_WITHIN_MS);
      this.pending.set(id, data => {
        clearTimeout(timer);
        resolve(data);
      });
      proc.stdin.write(`${JSON.stringify({ id, action, hwnd })}\n`);
    });
  }

  private async poll(): Promise<void> {
    if (this.paused || this.pending.size > 2) return;
    const raw = (await this.send('snapshot')) as { fullscreen?: boolean; windows?: DesktopWindow[] | DesktopWindow } | null;
    if (!raw) return;
    // Windows PowerShell unwraps one-element lists.
    const windows = Array.isArray(raw.windows) ? raw.windows : raw.windows ? [raw.windows] : [];
    this.onSnapshot({ fullscreen: Boolean(raw.fullscreen), windows });
  }

  async focus(hwnd: string): Promise<boolean> {
    if (!/^\d+$/.test(hwnd)) return false;
    return Boolean(((await this.send('focus', hwnd)) as { ok?: boolean } | null)?.ok);
  }

  /**
   * Turns the transparent strip into a true popup window. Without this Windows draws a resize
   * border and rounded corners of its own around it.
   */
  async makePopup(hwnd: Buffer): Promise<void> {
    if (process.platform !== 'win32') return;
    const id = hwnd.length >= 8 ? hwnd.readBigInt64LE(0).toString() : String(hwnd.readUInt32LE(0));
    await this.send('makePopup', id);
  }
}
