import fs from 'node:fs';
import path from 'node:path';
import { AGENT_IDS, type AgentId } from '../../shared/agents';
import type { AgentSnapshot, IndexProgress } from '../../shared/domain';
import { EMPTY_FORECAST, forecastAgent } from '../../shared/forecast';
import { HOUR, MINUTE, localDayStart } from '../../shared/time';
import { ChangeEmitter } from '../emitter';
import type { Database } from '../storage/database';
import type { SettingsStore } from '../storage/settings';
import { UsageLedger } from './ledger';
import { LogIndexer } from './logIndexer';
import { LOG_SOURCES, isInternalWorkspace, type LogSource } from './logSources';
import { antigravityProvider } from './providers/antigravity';
import { claudeProvider } from './providers/claude';
import { codexProvider } from './providers/codex';
import { dshProvider, dshUsageFile } from './providers/dsh';
import { RateLimitedError, rollForward, type QuotaProvider, type QuotaReading } from './providers/types';
import { SampleStore } from './samples';
import type { SessionTracker } from './sessions';

export const PROVIDERS: Record<AgentId, QuotaProvider> = {
  claude: claudeProvider,
  codex: codexProvider,
  antigravity: antigravityProvider,
  dsh: dshProvider
};

const TICK_MS = 15_000;
const LOG_DEBOUNCE_MS = 1200;
/** Past this age a reading that can't be refreshed says less than an estimate from the logs. */
const STALE_LIMIT_MS = 5 * HOUR;

interface AgentState {
  reading: QuotaReading | null;
  fromLogs: QuotaReading | null;
  stale: boolean;
  error: string | null;
  failures: number;
  attemptedAtMs: number;
  notBeforeMs: number;
  running: Promise<void> | null;
}

export interface TelemetryOptions {
  homeDir: string;
  providers?: Record<AgentId, QuotaProvider>;
  sources?: LogSource[];
  now?: () => number;
}

/** Owns every number on screen: when to ask vendors, what to keep when they don't answer, what logs add. */
export class TelemetryService extends ChangeEmitter {
  readonly ledger: UsageLedger;
  readonly indexer: LogIndexer;
  private readonly samples: SampleStore;
  private readonly providers: Record<AgentId, QuotaProvider>;
  private readonly state = {} as Record<AgentId, AgentState>;
  private readonly workspaces = new Map<string, number>();
  private freshWorkspaces = false;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly dirty = new Map<AgentId, { files: Set<string>; timer: NodeJS.Timeout }>();
  private readonly now: () => number;
  private tickTimer: NodeJS.Timeout | null = null;
  private suspended = false;
  private prunedAtMs = 0;

  constructor(
    private readonly db: Database,
    private readonly settings: SettingsStore,
    private readonly sessions: SessionTracker,
    private readonly options: TelemetryOptions
  ) {
    super();
    this.now = options.now ?? Date.now;
    this.providers = options.providers ?? PROVIDERS;
    this.ledger = new UsageLedger(db);
    this.samples = new SampleStore(db);
    for (const agent of AGENT_IDS) {
      const reading = db.getKv<QuotaReading>(`quota:${agent}`);
      this.state[agent] = {
        reading,
        fromLogs: null,
        stale: reading !== null && this.now() - reading.atMs > 30 * MINUTE,
        error: null,
        failures: 0,
        attemptedAtMs: 0,
        notBeforeMs: 0,
        running: null
      };
    }
    this.indexer = new LogIndexer(db, this.ledger, options.homeDir, options.sources ?? LOG_SOURCES, agent => ({
      workspace: (p, atMs) => this.sawWorkspace(p, atMs),
      session: s => this.sessions.update({ agent, origin: 'log', ...s }),
      // Written to the database only after the scan: this runs inside the indexer's transaction.
      quota: q => {
        const st = this.state[agent];
        if (q.atMs > (st.fromLogs?.atMs ?? 0)) st.fromLogs = { source: 'official', ...q };
      }
    }));
    this.indexer.onChange(() => this.changed());
  }

  /* ----------------------------------------------------------- lifecycle */

  start(): void {
    this.watchLogs();
    for (const { agent } of LOG_SOURCES) void this.scan(agent);
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.indexer.stop();
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    for (const { timer } of this.dirty.values()) clearTimeout(timer);
    this.dirty.clear();
  }

  /** Locked screen or sleeping machine: nobody is looking, so don't ask. */
  setSuspended(flag: boolean): void {
    this.suspended = flag;
    if (!flag) this.tick();
  }

  private tick(): void {
    const now = this.now();
    this.watchLogs();
    if (now - this.prunedAtMs > 6 * HOUR) {
      this.prunedAtMs = now;
      this.ledger.prune(now);
      this.samples.prune(now);
    }
    if (!this.suspended) for (const agent of AGENT_IDS) if (this.isDue(agent, now)) void this.refresh(agent);
    // Forecasts and "x minutes ago" move with the clock even when nothing else does.
    this.changed();
  }

  private isDue(agent: AgentId, now: number): boolean {
    const st = this.state[agent];
    if (!this.settings.get().enabledAgents[agent] || st.running || now < st.notBeforeMs) return false;
    const { activeEveryMs, idleEveryMs } = this.providers[agent];
    const active = now - this.sessions.lastSeen(agent) < 10 * MINUTE;
    return now - st.attemptedAtMs >= (active ? activeEveryMs : idleEveryMs);
  }

  /* --------------------------------------------------------------- quota */

  /** User asked: ignore the schedule, but not the vendor's rate limit. */
  async refreshAll(): Promise<void> {
    const now = this.now();
    const enabled = this.settings.get().enabledAgents;
    await Promise.all(
      AGENT_IDS.filter(a => enabled[a] && !(this.state[a].error && now < this.state[a].notBeforeMs && this.state[a].failures === 0)).map(
        a => this.refresh(a)
      )
    );
  }

  refresh(agent: AgentId): Promise<void> {
    const st = this.state[agent];
    st.running ??= this.read(agent).finally(() => {
      st.running = null;
      this.changed();
    });
    return st.running;
  }

  private async read(agent: AgentId): Promise<void> {
    const st = this.state[agent];
    const provider = this.providers[agent];
    const nowMs = this.now();
    st.attemptedAtMs = nowMs;
    const ctx = {
      homeDir: this.options.homeDir,
      nowMs,
      settings: this.settings.get(),
      claudeToken: this.settings.getClaudeToken(),
      ledger: this.ledger,
      fromLogs: st.fromLogs
    };
    let reading: QuotaReading | null = null;
    try {
      reading = await provider.read(ctx);
      st.error = null;
      st.failures = 0;
      st.notBeforeMs = 0;
    } catch (err) {
      st.error = err instanceof Error ? err.message : String(err);
      if (err instanceof RateLimitedError) {
        st.failures = 0;
        st.notBeforeMs = nowMs + err.retryAfterMs;
      } else {
        st.failures += 1;
        st.notBeforeMs = nowMs + Math.min(30 * MINUTE, MINUTE * 2 ** (st.failures - 1));
      }
      // Flipping between a real reading and a guess is worse than showing a slightly old real one.
      if (st.reading?.source === 'official' && nowMs - st.reading.atMs < STALE_LIMIT_MS) {
        st.stale = true;
        return;
      }
    }
    reading ??= provider.fallback?.(ctx) ?? null;
    if (reading) this.accept(agent, reading);
    else if (st.reading) st.stale = true;
  }

  private accept(agent: AgentId, reading: QuotaReading): void {
    const st = this.state[agent];
    const { sessions = [], workspaces = [], usage = [], ...keep } = reading;
    if (st.reading && st.reading.source === reading.source && reading.atMs < st.reading.atMs) return;
    st.reading = keep;
    st.stale = false;
    this.db.setKv(`quota:${agent}`, keep);
    this.samples.record(agent, keep.windows, keep.atMs);
    if (usage.length) this.db.tx(() => usage.forEach(r => this.ledger.record(agent, r)));
    for (const w of workspaces) this.sawWorkspace(w, reading.atMs);
    for (const s of sessions) this.sessions.update({ ...s, atMs: s.updatedAtMs });
  }

  /* ---------------------------------------------------------------- logs */

  async scan(agent: AgentId, files?: string[]): Promise<void> {
    await this.indexer.scan(agent, files);
    const st = this.state[agent];
    if (st.fromLogs && st.fromLogs.atMs > (st.reading?.atMs ?? 0)) this.accept(agent, st.fromLogs);
    if (agent === 'claude' && st.reading?.source === 'estimate') void this.refresh(agent);
    this.changed();
  }

  /** Folders appear when a tool is first used, so this is retried on every tick. */
  private watchLogs(): void {
    for (const { agent } of LOG_SOURCES) {
      const root = this.indexer.rootOf(agent);
      if (root) {
        this.watch(root, true, file => {
          if (this.indexer.accepts(agent, file)) this.markDirty(agent, file);
        });
      }
    }
    const dsh = dshUsageFile(this.options.homeDir);
    this.watch(path.dirname(dsh), false, file => {
      if (file === dsh) this.markDirty('dsh', file);
    });
  }

  private watch(dir: string, recursive: boolean, onFile: (file: string) => void): void {
    if (this.watchers.has(dir) || !fs.existsSync(dir)) return;
    try {
      const watcher = fs.watch(dir, { recursive }, (_event, name) => {
        if (name) onFile(path.join(dir, name.toString()));
      });
      watcher.on('error', () => {
        watcher.close();
        this.watchers.delete(dir);
      });
      this.watchers.set(dir, watcher);
    } catch {
      // retried on the next tick
    }
  }

  private markDirty(agent: AgentId, file: string): void {
    const pending = this.dirty.get(agent);
    if (pending) {
      pending.files.add(file);
      return;
    }
    const files = new Set([file]);
    const timer = setTimeout(() => {
      this.dirty.delete(agent);
      if (agent !== 'dsh') void this.scan(agent, [...files]);
      else if (this.settings.get().enabledAgents.dsh) void this.refresh('dsh');
    }, LOG_DEBOUNCE_MS);
    this.dirty.set(agent, { files, timer });
  }

  /* ---------------------------------------------------------- workspaces */

  private sawWorkspace(p: string, atMs: number): void {
    if (isInternalWorkspace(p)) return;
    if (!this.workspaces.has(p)) this.freshWorkspaces = true;
    if (atMs > (this.workspaces.get(p) ?? 0)) this.workspaces.set(p, atMs);
  }

  /** The most recent project folders, but only when a new one turned up since the last call. */
  takeNewWorkspaces(limit = 15): Array<{ path: string; atMs: number }> {
    if (!this.freshWorkspaces) return [];
    this.freshWorkspaces = false;
    return [...this.workspaces]
      .sort((a, b) => b[1] - a[1])
      .filter(([p]) => fs.existsSync(p))
      .slice(0, limit)
      .map(([p, atMs]) => ({ path: p, atMs }));
  }

  /* ------------------------------------------------------------ snapshot */

  get progress(): IndexProgress {
    return this.indexer.progress;
  }

  snapshot(agent: AgentId): AgentSnapshot {
    const now = this.now();
    const st = this.state[agent];
    const enabled = this.settings.get().enabledAgents[agent];
    const windows = rollForward(st.reading?.windows ?? [], now);
    return {
      agent,
      enabled,
      planLabel: st.reading?.planLabel ?? null,
      source: st.reading?.source ?? 'none',
      stale: st.stale,
      readAtMs: st.reading?.atMs ?? 0,
      windows,
      balance: st.reading?.balance ?? null,
      activity: this.sessions.activity(agent),
      error: st.error,
      today: this.ledger.totals(agent, localDayStart(now)),
      week: this.ledger.totals(agent, localDayStart(now, 6)),
      forecast: windows.length ? forecastAgent(windows, id => this.samples.get(agent, id), now) : EMPTY_FORECAST
    };
  }

  snapshots(): Record<AgentId, AgentSnapshot> {
    return Object.fromEntries(AGENT_IDS.map(a => [a, this.snapshot(a)])) as Record<AgentId, AgentSnapshot>;
  }
}
