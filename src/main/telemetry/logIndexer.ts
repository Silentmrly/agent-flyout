import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentId } from '../../shared/agents';
import type { IndexProgress } from '../../shared/domain';
import { DAY } from '../../shared/time';
import { ChangeEmitter } from '../emitter';
import type { Database } from '../storage/database';
import { EVENT_RETENTION_MS, type UsageLedger } from './ledger';
import type { LogSink, LogSource } from './logSources';

/** Bump when parsing changes in a way that makes earlier numbers wrong. Triggers a rebuild. */
const PARSER_VERSION = 1;
const HISTORY_MS = 90 * DAY;
const CHUNK = 2 * 1024 * 1024;
const MAX_LINE = 48 * 1024 * 1024;

interface Cursor {
  offset: number;
  state: Record<string, unknown>;
}

/**
 * Follows append-only JSONL logs. Every byte is read once, ever: offsets are committed in the same
 * transaction as the usage they produced, so a crash can neither lose nor double-count lines.
 */
export class LogIndexer extends ChangeEmitter {
  private readonly cursors = new Map<string, Cursor>();
  private readonly queues = new Map<AgentId, Promise<void>>();
  private readonly status: IndexProgress = { busy: false, done: 0, total: 0 };
  private active = 0;
  private stopped = false;

  constructor(
    private readonly db: Database,
    private readonly ledger: UsageLedger,
    private readonly homeDir: string,
    private readonly sources: LogSource[],
    private readonly sinkFor: (agent: AgentId) => Omit<LogSink, 'usage'>
  ) {
    super();
    if (db.getKv<number>('parserVersion') !== PARSER_VERSION) {
      db.sql.exec('DELETE FROM usage_events; DELETE FROM usage_buckets; DELETE FROM log_cursors;');
      db.setKv('parserVersion', PARSER_VERSION);
    }
    for (const r of db.sql.prepare('SELECT * FROM log_cursors').all() as unknown as Array<{
      path: string;
      offset: number;
      state: string;
    }>) {
      this.cursors.set(r.path, { offset: r.offset, state: JSON.parse(r.state) });
    }
  }

  get progress(): IndexProgress {
    return { ...this.status };
  }

  stop(): void {
    this.stopped = true;
  }

  rootOf(agent: AgentId): string | null {
    return this.sources.find(s => s.agent === agent)?.root(this.homeDir) ?? null;
  }

  accepts(agent: AgentId, file: string): boolean {
    return Boolean(this.sources.find(s => s.agent === agent)?.accepts(file));
  }

  /** Reads what is new. Without `files` the whole log folder is checked. Calls for one agent never overlap. */
  scan(agent: AgentId, files?: string[]): Promise<void> {
    const run = (this.queues.get(agent) ?? Promise.resolve()).then(() => this.scanNow(agent, files));
    this.queues.set(
      agent,
      run.catch(err => console.error(`[indexer] ${agent}`, err))
    );
    return run;
  }

  private async scanNow(agent: AgentId, only?: string[]): Promise<void> {
    const source = this.sources.find(s => s.agent === agent);
    if (!source || this.stopped) return;
    const cutoff = Date.now() - HISTORY_MS;
    const pending: Array<{ file: string; size: number; mtimeMs: number }> = [];
    for (const file of only ?? (await listFiles(source.root(this.homeDir)))) {
      if (!source.accepts(file)) continue;
      const st = await fs.stat(file).catch(() => null);
      if (st && st.mtimeMs >= cutoff && st.size !== (this.cursors.get(file)?.offset ?? 0)) {
        pending.push({ file, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
    if (pending.length === 0) return;

    // Newest first: today's numbers are right long before the backlog is finished.
    pending.sort((a, b) => b.mtimeMs - a.mtimeMs);
    this.active += 1;
    this.status.total += pending.length;
    this.status.busy = true;
    try {
      for (const f of pending) {
        if (this.stopped) return;
        await this.readFile(source, f.file, f.size, f.mtimeMs).catch(err =>
          console.error(`[indexer] ${f.file}: ${err instanceof Error ? err.message : err}`)
        );
        this.status.done += 1;
        this.changed();
      }
    } finally {
      this.active -= 1;
      if (this.active === 0) Object.assign(this.status, { busy: false, done: 0, total: 0 });
      this.changed();
    }
  }

  private async readFile(source: LogSource, file: string, size: number, mtimeMs: number): Promise<void> {
    const known = this.cursors.get(file);
    const rewritten = known !== undefined && size < known.offset;
    let offset = known && !rewritten ? known.offset : 0;
    const state = known && !rewritten ? { ...known.state } : {};
    // A rewritten file is read again. Events old enough to have left the de-duplication table were counted before.
    const ignoreBefore = rewritten ? Date.now() - EVENT_RETENTION_MS : 0;

    const handle = await fs.open(file, 'r');
    try {
      let carry = Buffer.alloc(0);
      while (offset + carry.length < size && !this.stopped) {
        const want = Math.min(CHUNK, size - offset - carry.length);
        const chunk = Buffer.allocUnsafe(want);
        const { bytesRead } = await handle.read(chunk, 0, want, offset + carry.length);
        if (bytesRead === 0) break;
        const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
        const atEnd = offset + buf.length >= size;
        const consumed = this.ingest(source, file, buf, offset, atEnd, mtimeMs, state, ignoreBefore);
        offset += consumed;
        carry = Buffer.from(buf.subarray(consumed));
        if (carry.length > MAX_LINE) {
          offset += carry.length;
          carry = Buffer.alloc(0);
        }
        // Yield so the window stays responsive while months of logs are read.
        await new Promise(resolve => setImmediate(resolve));
      }
    } finally {
      await handle.close();
    }
  }

  /** Handles every complete line in `buf`, commits, and returns how many bytes were used up. */
  private ingest(
    source: LogSource,
    file: string,
    buf: Buffer,
    base: number,
    atEnd: boolean,
    mtimeMs: number,
    state: Record<string, unknown>,
    ignoreBefore: number
  ): number {
    const { agent } = source;
    const sink: LogSink = {
      ...this.sinkFor(agent),
      usage: r => {
        if (r.atMs >= ignoreBefore) this.ledger.record(agent, r);
      }
    };
    const parse = (from: number, to: number): boolean => {
      const line = buf.toString('utf8', from, to).trim();
      if (!line) return true;
      try {
        source.parse(line, { key: `${file}:${base + from}`, file, mtimeMs, state }, sink);
        return true;
      } catch {
        return false;
      }
    };

    return this.db.tx(() => {
      let start = 0;
      for (let nl = buf.indexOf(10, start); nl !== -1; nl = buf.indexOf(10, start)) {
        parse(start, nl); // a malformed line is skipped, it will never become valid
        start = nl + 1;
      }
      // The last line may still be being written. Accept it only once it parses.
      if (atEnd && start < buf.length && parse(start, buf.length)) start = buf.length;
      const cursor = { offset: base + start, state: { ...state } };
      this.cursors.set(file, cursor);
      this.db.sql
        .prepare('INSERT OR REPLACE INTO log_cursors VALUES (?, ?, ?, ?)')
        .run(file, agent, cursor.offset, JSON.stringify(cursor.state));
      return start;
    });
  }
}

async function listFiles(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name));
}
