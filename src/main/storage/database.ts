import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as Sqlite } from 'node:sqlite';

/** Ordered, append-only. `user_version` records how many have run. */
const MIGRATIONS: string[] = [
  // 1: the tables v0.1 created. IF NOT EXISTS so existing installs keep their history.
  `CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS collab_channels (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_path TEXT,
     unread_count INTEGER NOT NULL DEFAULT 0, last_message_at_ms INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS collab_messages (
     id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, sender TEXT NOT NULL, target_agent TEXT,
     kind TEXT NOT NULL, content TEXT NOT NULL, redacted_count INTEGER NOT NULL DEFAULT 0,
     request_reply INTEGER NOT NULL DEFAULT 0, allow_write INTEGER NOT NULL DEFAULT 0,
     auto_turn_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
     created_at_ms INTEGER NOT NULL, chain_id TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON collab_messages(channel_id, created_at_ms);`,
  // 2: threads, runs, usage ledger, quota samples.
  `CREATE INDEX IF NOT EXISTS idx_messages_chain ON collab_messages(chain_id, created_at_ms);
   CREATE TABLE runs (
     id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, workspace_id TEXT NOT NULL, message_id TEXT NOT NULL,
     reply_id TEXT, agent TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
     started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, error TEXT, auto INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX idx_runs_thread ON runs(thread_id, started_at_ms);
   CREATE TABLE usage_events (
     agent TEXT NOT NULL, key TEXT NOT NULL, at_ms INTEGER NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL,
     input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
     cost REAL NOT NULL, PRIMARY KEY (agent, key)
   ) WITHOUT ROWID;
   CREATE INDEX idx_usage_events_time ON usage_events(agent, at_ms);
   CREATE TABLE usage_buckets (
     agent TEXT NOT NULL, bucket_ms INTEGER NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL,
     input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
     cost REAL NOT NULL, PRIMARY KEY (agent, bucket_ms, model, project)
   ) WITHOUT ROWID;
   CREATE INDEX idx_usage_buckets_time ON usage_buckets(bucket_ms);
   CREATE TABLE log_cursors (
     path TEXT PRIMARY KEY, agent TEXT NOT NULL, offset INTEGER NOT NULL, state TEXT NOT NULL
   );
   CREATE TABLE quota_samples (
     agent TEXT NOT NULL, window_id TEXT NOT NULL, at_ms INTEGER NOT NULL, remaining REAL NOT NULL,
     PRIMARY KEY (agent, window_id, at_ms)
   ) WITHOUT ROWID;`
];

export class Database {
  readonly dataDir: string;
  readonly sql: Sqlite;

  constructor(dataDir?: string) {
    this.dataDir = dataDir || path.join(os.homedir(), '.agent-flyout');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.sql = this.open(path.join(this.dataDir, 'flyout.sqlite'));
    this.importLegacyJson();
  }

  private open(file: string): Sqlite {
    try {
      return this.connect(file);
    } catch (err) {
      // A damaged file must not keep the app from starting. Keep it aside for recovery.
      if (!/not a database|malformed|corrupt/i.test(String(err))) throw err;
      const aside = `${file}.damaged-${Date.now()}`;
      fs.renameSync(file, aside);
      for (const suffix of ['-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
      console.error(`[storage] database was damaged, moved to ${aside}`);
      return this.connect(file);
    }
  }

  private connect(file: string): Sqlite {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
      const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
      for (let v = version; v < MIGRATIONS.length; v++) {
        db.exec(`BEGIN; ${MIGRATIONS[v]} PRAGMA user_version = ${v + 1}; COMMIT;`);
      }
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** v0.1 wrote state.json on runtimes without node:sqlite. Carry the settings over once. */
  private importLegacyJson(): void {
    const file = path.join(this.dataDir, 'state.json');
    if (this.getKv('settings') !== null || !fs.existsSync(file)) return;
    try {
      const old = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const key of ['settings', 'mcpStash', 'prompts']) if (old[key]) this.setKv(key, old[key]);
    } catch {
      // unreadable leftovers are not worth failing for
    }
  }

  tx<T>(fn: () => T): T {
    this.sql.exec('BEGIN');
    try {
      const out = fn();
      this.sql.exec('COMMIT');
      return out;
    } catch (err) {
      this.sql.exec('ROLLBACK');
      throw err;
    }
  }

  getKv<T = unknown>(key: string): T | null {
    const row = this.sql.prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  setKv(key: string, value: unknown): void {
    this.sql
      .prepare('INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  close(): void {
    try {
      this.sql.close();
    } catch {
      // already closed
    }
  }
}
