import type { AgentId } from '../../shared/agents';
import type { QuotaWindow } from '../../shared/domain';
import type { QuotaSample } from '../../shared/forecast';
import { DAY } from '../../shared/time';
import type { Database } from '../storage/database';

const KEEP_MS = 8 * DAY;

/** History of quota readings, the evidence behind burn rates. Survives restarts. */
export class SampleStore {
  private readonly cache = new Map<string, QuotaSample[]>();

  constructor(private readonly db: Database) {
    const rows = db.sql
      .prepare('SELECT agent, window_id, at_ms, remaining FROM quota_samples ORDER BY at_ms')
      .all() as unknown as Array<{ agent: string; window_id: string; at_ms: number; remaining: number }>;
    for (const r of rows) this.list(r.agent, r.window_id).push({ atMs: r.at_ms, remaining: r.remaining });
  }

  private list(agent: string, windowId: string): QuotaSample[] {
    const key = `${agent}\n${windowId}`;
    let list = this.cache.get(key);
    if (!list) this.cache.set(key, (list = []));
    return list;
  }

  get(agent: AgentId, windowId: string): QuotaSample[] {
    return this.list(agent, windowId);
  }

  record(agent: AgentId, windows: QuotaWindow[], atMs: number): void {
    const put = this.db.sql.prepare('INSERT OR REPLACE INTO quota_samples VALUES (?, ?, ?, ?)');
    const drop = this.db.sql.prepare('DELETE FROM quota_samples WHERE agent = ? AND window_id = ? AND at_ms = ?');
    this.db.tx(() => {
      for (const w of windows) {
        const list = this.list(agent, w.id);
        const last = list[list.length - 1];
        if (last && last.atMs >= atMs) continue;
        // Run-length: while the value is flat keep only the first and the latest point.
        if (last && list.length > 1 && last.remaining === w.remainingPercent && list[list.length - 2].remaining === last.remaining) {
          drop.run(agent, w.id, last.atMs);
          list.pop();
        }
        list.push({ atMs, remaining: w.remainingPercent });
        put.run(agent, w.id, atMs, w.remainingPercent);
        while (list.length && list[0].atMs < atMs - KEEP_MS) list.shift();
      }
    });
  }

  prune(nowMs: number): void {
    this.db.sql.prepare('DELETE FROM quota_samples WHERE at_ms < ?').run(nowMs - KEEP_MS);
  }
}
