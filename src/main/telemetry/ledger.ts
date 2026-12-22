import { AGENTS, AGENT_IDS, type AgentId } from '../../shared/agents';
import type { LedgerDay, LedgerReport, LedgerRow, TokenTotals } from '../../shared/domain';
import { baseName } from '../../shared/format';
import { costUsd } from '../../shared/pricing';
import { DAY, MINUTE, lastDateKeys, localDateKey, localDayStart } from '../../shared/time';
import type { Database } from '../storage/database';

export interface UsageRecord {
  /** Unique per agent. The same key seen again replaces the earlier record (streamed messages grow). */
  key: string;
  atMs: number;
  model: string;
  project: string;
  /** Uncached input. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** Known cost; otherwise derived from the price table. */
  cost?: number;
}

/** Fine enough for every time zone's day boundary, coarse enough to keep forever. */
const BUCKET_MS = 30 * MINUTE;
/** Raw events only exist to de-duplicate and to sum short windows. */
export const EVENT_RETENTION_MS = 14 * DAY;

interface SumRow {
  input: number | null;
  cached: number | null;
  output: number | null;
  cost: number | null;
}

const ZERO: TokenTotals = { input: 0, cached: 0, output: 0, total: 0, costUsd: 0 };

function toTotals(r: SumRow | undefined): TokenTotals {
  const input = r?.input ?? 0;
  const cached = r?.cached ?? 0;
  const output = r?.output ?? 0;
  return { input, cached, output, total: input + cached + output, costUsd: r?.cost ?? 0 };
}

function add(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: a.input + b.input,
    cached: a.cached + b.cached,
    output: a.output + b.output,
    total: a.total + b.total,
    costUsd: a.costUsd + b.costUsd
  };
}

const SUMS =
  'SUM(input + cache_write) AS input, SUM(cache_read) AS cached, SUM(output) AS output, SUM(cost) AS cost';

export class UsageLedger {
  private readonly findEvent;
  private readonly putEvent;
  private readonly bumpBucket;
  private readonly sumRange;

  constructor(private readonly db: Database) {
    const { sql } = db;
    this.findEvent = sql.prepare('SELECT * FROM usage_events WHERE agent = ? AND key = ?');
    this.putEvent = sql.prepare('INSERT OR REPLACE INTO usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    this.bumpBucket = sql.prepare(
      `INSERT INTO usage_buckets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET input = input + excluded.input, cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write, output = output + excluded.output, cost = cost + excluded.cost`
    );
    this.sumRange = sql.prepare(
      `SELECT ${SUMS} FROM usage_buckets WHERE agent = ? AND bucket_ms >= ? AND bucket_ms < ?`
    );
  }

  /** Call inside a transaction when recording many. */
  record(agent: AgentId, r: UsageRecord): void {
    if (r.input + r.cacheRead + r.cacheWrite + r.output <= 0 && !r.cost) return;
    const prev = this.findEvent.get(agent, r.key) as
      | (Record<'at_ms' | 'input' | 'cache_read' | 'cache_write' | 'output' | 'cost', number> & {
          model: string;
          project: string;
        })
      | undefined;
    if (prev) {
      if (r.output < prev.output) return;
      this.bump(agent, prev.at_ms, prev.model, prev.project, [
        -prev.input,
        -prev.cache_read,
        -prev.cache_write,
        -prev.output,
        -prev.cost
      ]);
    }
    const cost = r.cost ?? costUsd(r, r.model, agent);
    this.putEvent.run(agent, r.key, r.atMs, r.model, r.project, r.input, r.cacheRead, r.cacheWrite, r.output, cost);
    this.bump(agent, r.atMs, r.model, r.project, [r.input, r.cacheRead, r.cacheWrite, r.output, cost]);
  }

  private bump(agent: AgentId, atMs: number, model: string, project: string, v: number[]): void {
    this.bumpBucket.run(agent, Math.floor(atMs / BUCKET_MS) * BUCKET_MS, model, project, ...v);
  }

  prune(nowMs: number): void {
    this.db.sql.prepare('DELETE FROM usage_events WHERE at_ms < ?').run(nowMs - EVENT_RETENTION_MS);
  }

  totals(agent: AgentId, fromMs: number, toMs = Number.MAX_SAFE_INTEGER): TokenTotals {
    return toTotals(this.sumRange.get(agent, fromMs, toMs) as unknown as SumRow);
  }

  /** Quota-weighted usage for local estimates: cache reads count a tenth, output triple. */
  weighted(agent: AgentId, sinceMs: number): { tokens: number; oldestMs: number | null } {
    const row = this.db.sql
      .prepare(
        `SELECT SUM(input + cache_write + cache_read * 0.1 + output * 3) AS tokens, MIN(at_ms) AS oldest
         FROM usage_events WHERE agent = ? AND at_ms >= ?`
      )
      .get(agent, sinceMs) as { tokens: number | null; oldest: number | null };
    return { tokens: row.tokens ?? 0, oldestMs: row.oldest };
  }

  report(days: number, nowMs: number): LedgerReport {
    const from = localDayStart(nowMs, days - 1);
    const rows = this.db.sql
      .prepare(
        `SELECT agent, bucket_ms, ${SUMS} FROM usage_buckets WHERE bucket_ms >= ? GROUP BY agent, bucket_ms`
      )
      .all(from) as unknown as Array<SumRow & { agent: AgentId; bucket_ms: number }>;

    const byDate = new Map<string, LedgerDay>(lastDateKeys(days, nowMs).map(date => [date, { date, byAgent: {} }]));
    const rhythm = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
    let totals = ZERO;
    for (const row of rows) {
      const t = toTotals(row);
      const at = new Date(row.bucket_ms);
      totals = add(totals, t);
      rhythm[(at.getDay() + 6) % 7][at.getHours()] += t.total;
      const day = byDate.get(localDateKey(row.bucket_ms));
      if (day) day.byAgent[row.agent] = add(day.byAgent[row.agent] ?? ZERO, t);
    }

    const previousTotals = AGENT_IDS.map(id => this.totals(id, localDayStart(nowMs, days * 2 - 1), from)).reduce(add);
    const first = this.db.sql.prepare('SELECT MIN(bucket_ms) AS t FROM usage_buckets').get() as { t: number | null };
    return {
      days,
      daily: Array.from(byDate.values()),
      totals,
      previousTotals,
      byProject: this.breakdown('project', from),
      byModel: this.breakdown('model', from),
      rhythm,
      firstRecordMs: first.t
    };
  }

  private breakdown(column: 'project' | 'model', fromMs: number): LedgerRow[] {
    const rows = this.db.sql
      .prepare(
        `SELECT ${column} AS key, MIN(agent) AS agent, COUNT(DISTINCT agent) AS agents, ${SUMS}
         FROM usage_buckets WHERE bucket_ms >= ? GROUP BY ${column} ORDER BY SUM(cost) DESC LIMIT 12`
      )
      .all(fromMs) as unknown as Array<SumRow & { key: string; agent: AgentId; agents: number }>;
    return rows.map(r => ({
      ...toTotals(r),
      key: r.key,
      label: r.key ? (column === 'project' ? baseName(r.key) : r.key) : column === 'project' ? '未归属目录' : '未知模型',
      agent: r.agents === 1 && AGENTS[r.agent] ? r.agent : null
    }));
  }
}
