import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CollabChannel, CollabMessage, CollabMessageKind, WorkspaceWriteLock } from '../../shared/types';
import { AppDatabase } from '../storage/db';
import { redactSecrets } from '../security/redactor';

export const WRITE_LOCK_TTL_MS = 10 * 60_000;

export class CollabStore {
  private writeLocks: Map<string, WorkspaceWriteLock> = new Map();
  private listeners: Array<() => void> = [];

  constructor(private readonly db: AppDatabase, private readonly lockTtlMs = WRITE_LOCK_TTL_MS) {}

  onChange(cb: () => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter(fn => fn !== cb);
    };
  }

  private emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  normalizeWorkspaceKey(rawPath: string): string {
    return path.resolve(rawPath).toLowerCase();
  }

  resolveChannel(rawChannel?: string | null): CollabChannel {
    if (!rawChannel || rawChannel === '#global' || rawChannel === 'global' || rawChannel === '#全局') {
      return this.db.ensureChannel('#global', '#全局', null);
    }
    const existing = this.db.listChannels().find(c => c.id === rawChannel);
    if (existing) return existing;
    const norm = this.normalizeWorkspaceKey(rawChannel);
    const byNorm = this.db.listChannels().find(c => c.id === norm);
    if (byNorm) return byNorm;
    const name = `#${path.basename(rawChannel) || rawChannel}`;
    return this.db.ensureChannel(norm, name, rawChannel);
  }

  listChannels(): CollabChannel[] {
    return this.db.listChannels();
  }

  listMessages(channelId: string, limit = 80): CollabMessage[] {
    const ch = this.resolveChannel(channelId);
    return this.db.listMessages(ch.id, limit);
  }

  postMessage(input: {
    channel?: string | null;
    sender: CollabMessage['sender'];
    targetAgent?: CollabMessage['targetAgent'];
    kind?: CollabMessageKind;
    content: string;
    requestReply?: boolean;
    allowWrite?: boolean;
    autoTurnCount?: number;
    chainId?: string;
    status?: CollabMessage['status'];
  }): CollabMessage {
    const ch = this.resolveChannel(input.channel);
    const { sanitizedText, redactedCount } = redactSecrets(input.content);
    const msg: CollabMessage = {
      id: randomUUID(),
      channelId: ch.id,
      sender: input.sender,
      targetAgent: input.targetAgent ?? null,
      kind: input.kind || 'chat',
      content: sanitizedText,
      redactedCount,
      requestReply: Boolean(input.requestReply),
      allowWrite: Boolean(input.allowWrite),
      autoTurnCount: Number(input.autoTurnCount || 0),
      status: input.status || 'delivered',
      createdAtMs: Date.now(),
      chainId: input.chainId || randomUUID()
    };
    this.db.appendMessage(msg);
    this.emit();
    return msg;
  }

  /** Highest turn count seen on a chain, or null if the chain is unknown. */
  getChainTurnCount(chainId: string): number | null {
    return this.db.getChainMaxTurn(chainId);
  }

  updateMessageStatus(id: string, status: CollabMessage['status']): void {
    this.db.updateMessageStatus(id, status);
    this.emit();
  }

  clearChannel(channelId: string): void {
    const ch = this.resolveChannel(channelId);
    this.db.clearChannelMessages(ch.id);
    this.db.markChannelRead(ch.id);
    this.emit();
  }

  markChannelRead(channelId: string): void {
    const ch = this.resolveChannel(channelId);
    // Only broadcast when something changed; an unconditional emit made the renderer's
    // "mark read on state update" effect loop forever while the collab tab was open.
    if (this.db.markChannelRead(ch.id)) this.emit();
  }

  private pruneExpiredLocks(nowMs = Date.now()): void {
    let changed = false;
    for (const [key, lock] of this.writeLocks.entries()) {
      if (nowMs - lock.acquiredAtMs > this.lockTtlMs) {
        this.writeLocks.delete(key);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  acquireWriteLock(
    workspacePath: string,
    agent: string,
    nowMs = Date.now()
  ): { ok: boolean; holder?: string; lock?: WorkspaceWriteLock } {
    this.pruneExpiredLocks(nowMs);
    const key = this.normalizeWorkspaceKey(workspacePath);
    const existing = this.writeLocks.get(key);
    if (existing && existing.holderAgent !== agent) {
      return { ok: false, holder: existing.holderAgent };
    }
    const lock: WorkspaceWriteLock = {
      workspacePath,
      holderAgent: agent,
      acquiredAtMs: nowMs
    };
    this.writeLocks.set(key, lock);
    this.emit();
    return { ok: true, lock };
  }

  releaseWriteLock(workspacePath: string, agent: string): { ok: boolean } {
    const key = this.normalizeWorkspaceKey(workspacePath);
    const existing = this.writeLocks.get(key);
    if (!existing) return { ok: true };
    if (existing.holderAgent !== agent && agent !== 'system') {
      return { ok: false };
    }
    this.writeLocks.delete(key);
    this.emit();
    return { ok: true };
  }

  getWriteLockHolder(workspacePath: string, nowMs = Date.now()): string | null {
    this.pruneExpiredLocks(nowMs);
    return this.writeLocks.get(this.normalizeWorkspaceKey(workspacePath))?.holderAgent ?? null;
  }

  forceReleaseWriteLock(workspacePath: string): void {
    const key = this.normalizeWorkspaceKey(workspacePath);
    if (this.writeLocks.delete(key)) {
      this.emit();
    }
  }

  listWriteLocks(): WorkspaceWriteLock[] {
    this.pruneExpiredLocks();
    return Array.from(this.writeLocks.values());
  }
}
