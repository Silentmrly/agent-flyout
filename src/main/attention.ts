import { randomUUID } from 'node:crypto';
import { AGENTS } from '../shared/agents';
import type { AgentSnapshot, AttentionItem } from '../shared/domain';
import { formatClock, formatDuration } from '../shared/format';
import { HOUR, MINUTE } from '../shared/time';
import { ChangeEmitter } from './emitter';
import type { Database } from './storage/database';

const INFO_POPUP_MS = 10_000;
const INFO_KEEP_MS = 8 * HOUR;
const MAX_ITEMS = 40;

export type AttentionInput = Omit<AttentionItem, 'id' | 'createdAtMs'> & {
  /** Once dismissed, this key stays silent (e.g. low quota in the same cycle). */
  once?: boolean;
};

/** Everything that wants the user's eyes, in one keyed list instead of a single slot that overwrites itself. */
export class AttentionCenter extends ChangeEmitter {
  private readonly items = new Map<string, AttentionItem & { once?: boolean }>();
  private readonly silenced: Set<string>;
  private popupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database | null = null,
    private readonly now: () => number = Date.now
  ) {
    super();
    this.silenced = new Set(db?.getKv<string[]>('silenced') ?? []);
  }

  /** Returns the item when it is new, null when it only updated an existing one or is silenced. */
  push(input: AttentionInput): AttentionItem | null {
    if (this.silenced.has(input.key)) return null;
    const known = this.items.get(input.key);
    const item = { ...input, id: known?.id ?? randomUUID(), createdAtMs: known?.createdAtMs ?? this.now() };
    if (known && known.message === item.message && known.title === item.title) return null;
    this.items.set(input.key, item);
    this.trim();
    if (!known && item.severity === 'info') this.schedulePopupEnd();
    this.changed();
    return known ? null : item;
  }

  resolve(key: string): void {
    if (this.items.delete(key)) this.changed();
  }

  /** Drops every item of a family that is no longer true. */
  resolveExcept(prefix: string, keep: Set<string>): void {
    let any = false;
    for (const key of this.items.keys()) {
      if (key.startsWith(prefix) && !keep.has(key)) any = this.items.delete(key) || any;
    }
    if (any) this.changed();
  }

  dismiss(id: string): void {
    for (const [key, item] of this.items) if (item.id === id) this.silence(key, item);
    this.changed();
  }

  dismissAll(): void {
    for (const [key, item] of this.items) this.silence(key, item);
    this.changed();
  }

  private silence(key: string, item: { once?: boolean }): void {
    this.items.delete(key);
    if (!item.once) return;
    this.silenced.add(key);
    const recent = [...this.silenced].slice(-200);
    this.db?.setKv('silenced', recent);
  }

  list(): AttentionItem[] {
    this.trim();
    return [...this.items.values()]
      .map(({ once: _, ...item }) => item)
      .sort((a, b) => Number(b.severity === 'act') - Number(a.severity === 'act') || b.createdAtMs - a.createdAtMs);
  }

  /** What the strip should show: a blocked agent until handled, news only for a moment. */
  popup(): AttentionItem | null {
    const now = this.now();
    return this.list().find(i => i.severity === 'act' || now - i.createdAtMs < INFO_POPUP_MS) ?? null;
  }

  private trim(): void {
    const cutoff = this.now() - INFO_KEEP_MS;
    for (const [key, item] of this.items) {
      if (item.severity === 'info' && item.createdAtMs < cutoff) this.items.delete(key);
    }
    while (this.items.size > MAX_ITEMS) this.items.delete(this.items.keys().next().value!);
  }

  private schedulePopupEnd(): void {
    if (this.popupTimer) clearTimeout(this.popupTimer);
    this.popupTimer = setTimeout(() => this.changed(), INFO_POPUP_MS + 100);
    this.popupTimer.unref?.();
  }
}

/** Turns quota readings into at most one low warning per window and cycle, plus "you will run dry early". */
export function watchQuota(center: AttentionCenter, snap: AgentSnapshot, nowMs: number): void {
  const { agent } = snap;
  const keep = new Set<string>();
  if (snap.enabled && snap.source === 'official' && !snap.stale) {
    const name = AGENTS[agent].name;
    for (const w of snap.windows) {
      if (w.advisory || w.remainingPercent >= 15) continue;
      const key = `quota:${agent}:low:${w.id}:${cycle(w.resetsAtMs)}`;
      keep.add(key);
      center.push({
        key,
        once: true,
        kind: 'quota_low',
        severity: 'info',
        agent,
        title: `${name} ${w.pool ? `${w.pool} ` : ''}${w.label}只剩 ${Math.round(w.remainingPercent)}%`,
        message: w.resetsAtMs ? `${formatClock(w.resetsAtMs, nowMs)} 重置` : '余额不足，请及时充值',
        workspacePath: null
      });
    }
    const b = snap.forecast.binding;
    if (
      b?.verdict === 'runs_out' &&
      b.basis === 'recent' &&
      b.remaining >= 15 &&
      b.resetsAtMs !== null &&
      b.emptyAtMs! - nowMs < 2 * HOUR &&
      b.resetsAtMs - b.emptyAtMs! > 30 * MINUTE
    ) {
      const key = `quota:${agent}:forecast:${b.windowId}:${cycle(b.resetsAtMs)}`;
      keep.add(key);
      center.push({
        key,
        once: true,
        kind: 'quota_forecast',
        severity: 'info',
        agent,
        title: `${name} 按这个速度 ${formatClock(b.emptyAtMs!, nowMs)} 就见底`,
        message: `比重置早 ${formatDuration(b.resetsAtMs - b.emptyAtMs!)}，要长跑的活可以先换一家`,
        workspacePath: null
      });
    }
  }
  center.resolveExcept(`quota:${agent}:`, keep);
}

/** Vendors jitter the reset time by seconds between calls; the cycle is the same. */
const cycle = (resetsAtMs: number | null): string =>
  resetsAtMs === null ? 'balance' : String(Math.round(resetsAtMs / (10 * MINUTE)));

