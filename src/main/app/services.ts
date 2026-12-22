/** Builds the parts that know nothing about Electron and connects them. Also what the integration tests run. */
import path from 'node:path';
import { AGENTS, AGENT_IDS, isWorkerId } from '../../shared/agents';
import type { AgentSnapshot, NetHealth, ThreadSummary, ViewState, Workspace } from '../../shared/domain';
import { baseName } from '../../shared/format';
import { describeForecast, recommend } from '../../shared/forecast';
import type { AgentId, WorkerId } from '../../shared/agents';
import { AttentionCenter, watchQuota } from '../attention';
import { BoardStore } from '../collab/board';
import { TaskEngine } from '../collab/engine';
import { HubServer, type HookEvent } from '../collab/hub';
import { WriteLocks } from '../collab/locks';
import { createRunners, type Runners } from '../collab/runners';
import { ChangeEmitter } from '../emitter';
import { ConfigWriter } from '../integrations/configFiles';
import { McpServers } from '../integrations/mcpServers';
import { Mounts } from '../integrations/mounts';
import { Database } from '../storage/database';
import { SettingsStore, type SecretBox } from '../storage/settings';
import type { QuotaProvider } from '../telemetry/providers/types';
import { TelemetryService } from '../telemetry/service';
import { SessionTracker } from '../telemetry/sessions';

const DERIVE_MS = 150;
const HOOK_TURN_MS = 20_000;
/** Logs also contain short-lived helper sessions, so they need a longer turn to be worth a mention. */
const LOG_TURN_MS = 60_000;

export interface ServiceOptions {
  homeDir: string;
  dataDir: string;
  scriptsDir: string;
  secrets?: SecretBox | null;
  runners?: Runners;
  providers?: Record<AgentId, QuotaProvider>;
}

const flat = (s: string, max = 90) => {
  const one = s.replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};

export class Services extends ChangeEmitter {
  readonly db: Database;
  readonly settings: SettingsStore;
  readonly attention: AttentionCenter;
  readonly sessions: SessionTracker;
  readonly telemetry: TelemetryService;
  readonly board: BoardStore;
  readonly locks = new WriteLocks();
  readonly engine: TaskEngine;
  readonly hub: HubServer;
  readonly mcp: McpServers;
  readonly mounts: Mounts;
  net: NetHealth = { proxy: null, checkedAtMs: 0, endpoints: [] };
  private deriveTimer: NodeJS.Timeout | null = null;
  private threadCache: ThreadSummary[] | null = null;
  private workspaceCache: Workspace[] | null = null;

  constructor(options: ServiceOptions) {
    super();
    const { homeDir, dataDir } = options;
    this.db = new Database(dataDir);
    this.settings = new SettingsStore(this.db, options.secrets ?? null);
    this.attention = new AttentionCenter(this.db);

    this.sessions = new SessionTracker({
      waiting: s =>
        void this.attention.push({
          key: `approval:${s.agent}:${s.id}`,
          kind: 'approval',
          severity: 'act',
          agent: s.agent,
          title: `${AGENTS[s.agent].name} 在等你批准`,
          message: s.detail ? flat(s.detail) : s.title,
          workspacePath: s.workspacePath,
          hwnd: s.hwnd
        }),
      resumed: s => this.attention.resolve(`approval:${s.agent}:${s.id}`),
      turnDone: (s, durationMs, lastWords) => {
        if (durationMs < (s.origin === 'hook' ? HOOK_TURN_MS : LOG_TURN_MS)) return;
        if (this.engine.isOurs(s.agent, s.workspacePath)) return; // reported as a finished task instead
        this.attention.push({
          key: `turn:${s.agent}:${s.id}:${s.updatedAtMs}`,
          kind: 'turn_done',
          severity: 'info',
          agent: s.agent,
          title: `${AGENTS[s.agent].name} 做完了${s.workspacePath ? ` · ${baseName(s.workspacePath)}` : ''}`,
          message: flat(lastWords ?? s.title),
          workspacePath: s.workspacePath,
          hwnd: s.hwnd
        });
      }
    });

    this.telemetry = new TelemetryService(this.db, this.settings, this.sessions, { homeDir, providers: options.providers });
    this.board = new BoardStore(this.db);
    this.engine = new TaskEngine(
      this.board,
      this.locks,
      options.runners ?? createRunners(homeDir),
      {
        route: exclude => recommend(this.telemetry.snapshots(), Date.now(), exclude).best,
        failover: () => this.settings.get().failover,
        finished: (run, thread) => {
          if (run.status === 'aborted') return;
          const failed = run.status === 'failed';
          this.attention.push({
            key: `run:${run.id}`,
            kind: failed ? 'task_failed' : 'task_done',
            severity: 'info',
            agent: run.agent,
            title: `${AGENTS[run.agent].name} ${failed ? '没能完成' : run.status === 'handoff' ? '已接手' : '已回复'}：${thread.title}`,
            message: flat((failed ? run.error : thread.reply) ?? ''),
            workspacePath: this.board.get(run.workspaceId)?.path ?? null,
            threadId: run.threadId
          });
        },
        held: msg =>
          void this.attention.push({
            key: `held:${msg.threadId}`,
            kind: 'breaker',
            severity: 'act',
            agent: isWorkerId(msg.sender) ? msg.sender : 'claude',
            title: 'Agent 之间的讨论暂停了，等你放行',
            message: flat(msg.content),
            workspacePath: this.board.get(msg.workspaceId)?.path ?? null,
            threadId: msg.threadId
          })
      },
      homeDir
    );

    this.hub = new HubServer({
      dataDir,
      board: this.board,
      locks: this.locks,
      engine: this.engine,
      quotaSummary: () => this.quotaSummary(),
      recommendation: exclude => this.recommendation(exclude),
      onHook: e => this.onHook(e),
      onAgentMessage: msg => {
        if (!isWorkerId(msg.sender)) return;
        this.attention.push({
          key: `mention:${msg.id}`,
          kind: 'mention',
          severity: 'info',
          agent: msg.sender,
          title: `${AGENTS[msg.sender].name} 在协作板上留言`,
          message: flat(msg.content),
          workspacePath: this.board.get(msg.workspaceId)?.path ?? null,
          threadId: msg.threadId
        });
      }
    });

    const writer = new ConfigWriter(path.join(dataDir, 'backups'));
    this.mcp = new McpServers(this.db, writer, homeDir);
    this.mounts = new Mounts(writer, { homeDir, dataDir, scriptsDir: options.scriptsDir });

    for (const part of [this.settings, this.sessions, this.locks, this.engine, this.attention]) part.onChange(() => this.changed());
    this.board.onChange(() => {
      this.threadCache = null;
      this.workspaceCache = null;
      this.changed();
    });
    this.telemetry.onChange(() => (this.deriveTimer ??= setTimeout(() => this.derive(), DERIVE_MS)));
  }

  /** What follows from new numbers. Batched, because reading months of logs reports progress per file. */
  private derive(): void {
    this.deriveTimer = null;
    this.board.addWorkspaces(this.telemetry.takeNewWorkspaces());
    const now = Date.now();
    for (const id of AGENT_IDS) watchQuota(this.attention, this.telemetry.snapshot(id), now);
    this.changed();
  }

  private onHook(e: HookEvent): void {
    this.sessions.update({
      agent: e.agent,
      id: e.sessionId ?? `hook-${(e.cwd ?? '').toLowerCase()}`,
      atMs: Date.now(),
      status: e.status,
      origin: 'hook',
      workspacePath: e.cwd,
      title: e.status === 'running' && e.detail ? flat(e.detail, 60) : null,
      detail: e.status === 'running' ? undefined : (e.detail ?? undefined)
    });
  }

  /* --------------------------------------------------- what agents see */

  private describe(s: AgentSnapshot, now: number) {
    const iso = (ms: number | null) => (ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
    return {
      agent: s.agent,
      plan: s.planLabel,
      activity: s.activity,
      outlook: describeForecast(s.forecast, now),
      runwayMinutes: s.forecast.runwayMs === null ? null : Math.round(s.forecast.runwayMs / 60_000),
      blockedUntil: iso(s.forecast.blockedUntilMs),
      source: s.source === 'estimate' ? 'estimated from local logs' : s.stale ? 'official, last refresh failed' : s.source,
      windows: s.windows.map(w => ({
        label: w.pool ? `${w.pool} ${w.label}` : w.label,
        remainingPercent: w.remainingPercent,
        resetsAt: iso(w.resetsAtMs)
      })),
      todayTokens: s.today.total
    };
  }

  private quotaSummary() {
    const now = Date.now();
    const snaps = this.telemetry.snapshots();
    return {
      agents: AGENT_IDS.filter(id => snaps[id].enabled).map(id => this.describe(snaps[id], now)),
      sessions: this.sessions.list().map(({ hwnd: _h, ...s }) => s)
    };
  }

  private recommendation(exclude: WorkerId[]) {
    return recommend(this.telemetry.snapshots(), Date.now(), exclude);
  }

  /* ---------------------------------------------------- what the user sees */

  view(strip: ViewState['strip'], version: string): ViewState {
    const agents = this.telemetry.snapshots();
    this.workspaceCache ??= this.board.workspaces();
    this.threadCache ??= this.board.threads();
    const settings = this.settings.view();
    settings.activeWorkspace =
      this.workspaceCache.find(w => w.id === settings.activeWorkspace)?.id ??
      this.workspaceCache.find(w => w.path !== null)?.id ??
      null;
    return {
      agents,
      recommendation: recommend(agents, Date.now()),
      attention: this.attention.list(),
      popup: this.attention.popup(),
      sessions: this.sessions.list(),
      workspaces: this.workspaceCache,
      threads: this.threadCache,
      activeRuns: this.engine.activeRuns(),
      locks: this.locks.list(),
      settings,
      mount: this.mounts.status(),
      net: this.net,
      index: this.telemetry.progress,
      strip,
      version
    };
  }

  async start(port?: number): Promise<void> {
    await this.hub.start(port);
    this.telemetry.start();
  }

  async stop(): Promise<void> {
    this.engine.abortAll();
    this.telemetry.stop();
    if (this.deriveTimer) clearTimeout(this.deriveTimer);
    await this.hub.stop();
    this.db.close();
  }
}
