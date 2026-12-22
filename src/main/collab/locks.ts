import path from 'node:path';
import type { WriteLock } from '../../shared/domain';
import { MINUTE } from '../../shared/time';
import { ChangeEmitter } from '../emitter';

export const LOCK_TTL_MS = 10 * MINUTE;

/** One writer per folder. Locks expire so a crashed agent can't block a project for good. */
export class WriteLocks extends ChangeEmitter {
  private readonly locks = new Map<string, WriteLock & { keepAlive: boolean }>();

  constructor(
    private readonly ttlMs = LOCK_TTL_MS,
    private readonly now: () => number = Date.now
  ) {
    super();
  }

  private key(p: string): string {
    return path.resolve(p).toLowerCase();
  }

  private prune(): void {
    let any = false;
    for (const [key, l] of this.locks) {
      if (!l.keepAlive && this.now() - l.acquiredAtMs > this.ttlMs) any = this.locks.delete(key) || any;
    }
    if (any) queueMicrotask(() => this.changed());
  }

  /** `keepAlive` is for our own runs: they always release, however long they take. */
  acquire(workspacePath: string, holder: string, keepAlive = false): { ok: boolean; holder: string } {
    this.prune();
    const key = this.key(workspacePath);
    const existing = this.locks.get(key);
    if (existing && existing.holder !== holder) return { ok: false, holder: existing.holder };
    this.locks.set(key, {
      workspacePath,
      holder,
      acquiredAtMs: this.now(),
      keepAlive: keepAlive || Boolean(existing?.keepAlive)
    });
    this.changed();
    return { ok: true, holder };
  }

  release(workspacePath: string, holder: string): { ok: boolean } {
    const key = this.key(workspacePath);
    const existing = this.locks.get(key);
    if (existing && existing.holder !== holder) return { ok: false };
    if (this.locks.delete(key)) this.changed();
    return { ok: true };
  }

  force(workspacePath: string): void {
    if (this.locks.delete(this.key(workspacePath))) this.changed();
  }

  list(): WriteLock[] {
    this.prune();
    return [...this.locks.values()].map(({ keepAlive: _, ...l }) => l);
  }
}
