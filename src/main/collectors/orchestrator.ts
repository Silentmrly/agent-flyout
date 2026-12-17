import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActiveSessionInfo,
  AgentActivityState,
  AgentId,
  AgentQuotaSnapshot,
  AlertToast,
  HwndWindowEntry
} from '../../shared/types';
import { AppDatabase } from '../storage/db';
import { collectCodexSnapshot } from './codex';
import { collectAntigravitySnapshot } from './antigravity';
import { collectClaudeSnapshot } from './claude';
import { collectDshSnapshot } from './dsh';

export interface AgentCollectors {
  claude: typeof collectClaudeSnapshot;
  codex: typeof collectCodexSnapshot;
  antigravity: typeof collectAntigravitySnapshot;
  dsh: typeof collectDshSnapshot;
}

const DEFAULT_COLLECTORS: AgentCollectors = {
  claude: collectClaudeSnapshot,
  codex: collectCodexSnapshot,
  antigravity: collectAntigravitySnapshot,
  dsh: collectDshSnapshot
};

const LOW_QUOTA_PERCENT = 15;
const LOW_QUOTA_REARM_PERCENT = 20;
const SESSION_MAX_AGE_MS = 24 * 3600_000;
const COMPLETED_ALERT_MS = 12_000;
const MAX_TRACKED_SESSIONS = 60;

export class CollectorOrchestrator {
  private snapshots: Record<AgentId, AgentQuotaSnapshot>;
  private sessions: Map<string, ActiveSessionInfo> = new Map();
  private hookStates: Record<AgentId, { state: AgentActivityState; updatedAtMs: number; detail?: string }> = {
    claude: { state: 'idle', updatedAtMs: 0 },
    codex: { state: 'idle', updatedAtMs: 0 },
    antigravity: { state: 'idle', updatedAtMs: 0 },
    dsh: { state: 'idle', updatedAtMs: 0 }
  };
  private recentWorkspaces: string[] = [];
  private hwndWindows: HwndWindowEntry[] = [];
  private activeAlert: AlertToast | null = null;
  private isLocked = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimers: Map<AgentId, NodeJS.Timeout> = new Map();
  private watchers: fs.FSWatcher[] = [];
  private onChangeCallbacks: Array<() => void> = [];
  private inFlight: Map<AgentId, Promise<void>> = new Map();
  private rerunRequested: Set<AgentId> = new Set();
  private lowQuotaAlerted: Set<AgentId> = new Set();
  private alertTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly collectors: AgentCollectors = DEFAULT_COLLECTORS
  ) {
    const emptyDay = {
      date: new Date().toISOString().slice(0, 10),
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0
    };
    const makeEmpty = (agent: AgentId, displayName: string, enabled: boolean): AgentQuotaSnapshot => ({
      agent,
      displayName,
      enabled,
      planLabel: null,
      bottleneckPercent: null,
      windows: [],
      activityState: 'idle',
      lastUpdatedMs: 0,
      dataSource: 'unavailable',
      todayStats: emptyDay,
      sevenDayStats: [],
      sevenDayTotalTokens: 0,
      sevenDayTotalCostUsd: 0
    });
    const settings = this.db.getSettings();
    this.snapshots = {
      claude: makeEmpty('claude', 'Claude', settings.enabledAgents.claude),
      codex: makeEmpty('codex', 'Codex', settings.enabledAgents.codex),
      antigravity: makeEmpty('antigravity', 'Antigravity', settings.enabledAgents.antigravity),
      dsh: makeEmpty('dsh', 'DSH', settings.enabledAgents.dsh)
    };
  }

  syncEnabledFlags(): void {
    const enabledMap = this.db.getSettings().enabledAgents;
    for (const id of ['claude', 'codex', 'antigravity', 'dsh'] as AgentId[]) {
      this.snapshots[id].enabled = Boolean(enabledMap[id]);
    }
    if (this.activeAlert && !enabledMap[this.activeAlert.agent]) {
      this.activeAlert = null;
    }
  }

  onChange(cb: () => void): () => void {
    this.onChangeCallbacks.push(cb);
    return () => {
      this.onChangeCallbacks = this.onChangeCallbacks.filter(fn => fn !== cb);
    };
  }

  private emitChange(): void {
    for (const cb of this.onChangeCallbacks) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
  }

  start(): void {
    void this.refreshAll();
    // 15-minute low-frequency idle patrol
    this.pollTimer = setInterval(() => {
      if (!this.isLocked) {
        void this.refreshAll();
      }
    }, 15 * 60_000);
    this.startLogWatchers();
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.alertTimer) clearTimeout(this.alertTimer);
    this.alertTimer = null;
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
  }

  setScreenLocked(locked: boolean): void {
    const wasLocked = this.isLocked;
    this.isLocked = locked;
    if (wasLocked && !locked) {
      void this.refreshAll();
    }
  }

  private startLogWatchers(): void {
    const home = os.homedir();
    const watchTargets: Array<{ agent: AgentId; dir: string }> = [
      { agent: 'codex', dir: path.join(home, '.codex', 'sessions') },
      { agent: 'claude', dir: path.join(home, '.claude', 'projects') },
      { agent: 'dsh', dir: path.join(home, '.dsh') }
    ];

    for (const target of watchTargets) {
      try {
        if (!fs.existsSync(target.dir)) continue;
        const w = fs.watch(target.dir, { recursive: true }, (_eventType, filename) => {
          if (!filename) return;
          if (target.agent === 'dsh' && !filename.includes('.dshw-usage.json')) return;
          if (target.agent !== 'dsh' && !filename.endsWith('.jsonl')) return;
          this.scheduleAgentRefresh(target.agent, 3500);
        });
        this.watchers.push(w);
      } catch {
        // ignore watch failures on platforms/dirs without recursive support
      }
    }
  }

  scheduleAgentRefresh(agent: AgentId, delayMs = 3000): void {
    const prev = this.debounceTimers.get(agent);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.debounceTimers.delete(agent);
      void this.refreshAgent(agent);
    }, delayMs);
    this.debounceTimers.set(agent, t);
  }

  async refreshAll(): Promise<void> {
    await Promise.all([
      this.refreshAgent('claude'),
      this.refreshAgent('codex'),
      this.refreshAgent('antigravity'),
      this.refreshAgent('dsh')
    ]);
  }

  /**
   * Refresh one agent. Calls for the same agent never overlap: while one is
   * running, further requests are folded into a single follow-up run, so a
   * burst of log writes can't start several Codex app-server processes or
   * remote quota calls in parallel.
   */
  refreshAgent(agent: AgentId): Promise<void> {
    const running = this.inFlight.get(agent);
    if (running) {
      this.rerunRequested.add(agent);
      return running;
    }
    const task = (async () => {
      try {
        do {
          this.rerunRequested.delete(agent);
          await this.collectAgent(agent);
        } while (this.rerunRequested.has(agent));
      } finally {
        this.inFlight.delete(agent);
      }
    })();
    this.inFlight.set(agent, task);
    return task;
  }

  private async collectAgent(agent: AgentId): Promise<void> {
    const settings = this.db.getSettings();
    const collectedWorkspaces: string[] = [];

    // Disabled agents are not scanned at all: no log parsing, no CLI spawn, no network.
    if (!settings.enabledAgents[agent]) {
      this.snapshots[agent].enabled = false;
      this.lowQuotaAlerted.delete(agent);
      this.emitChange();
      return;
    }

    // Collectors start with synchronous file scans; yield first so a refresh of all
    // four agents doesn't hold the main process (and the window's IPC) in one block.
    await new Promise<void>(resolve => setImmediate(resolve));

    try {
      await this.runCollector(agent, settings, collectedWorkspaces);
    } catch (err) {
      // One failing collector must not take down the others or leave an
      // unhandled rejection; keep the last good numbers and say why.
      const reason = err instanceof Error ? err.message : String(err);
      this.snapshots[agent] = {
        ...this.snapshots[agent],
        enabled: true,
        error: `采集失败：${reason.slice(0, 120)}`
      };
    }

    this.afterCollect(agent, collectedWorkspaces);
  }

  private async runCollector(
    agent: AgentId,
    settings: ReturnType<AppDatabase['getSettings']>,
    collectedWorkspaces: string[]
  ): Promise<void> {
    if (agent === 'codex') {
      const res = await this.collectors.codex();
      res.snapshot.enabled = Boolean(settings.enabledAgents.codex);
      const hookOverride = this.getEffectiveState('codex', res.snapshot.activityState);
      res.snapshot.activityState = hookOverride;
      if (
        settings.enabledAgents.codex &&
        hookOverride === 'waiting_approval' &&
        this.snapshots.codex.activityState !== 'waiting_approval'
      ) {
        this.pushAlert({
          id: `alert-${Date.now()}-codex`,
          agent: 'codex',
          kind: 'waiting_approval',
          title: 'Codex 等待权限审批',
          message: '检测到命令或补丁需要你的确认',
          createdAtMs: Date.now()
        });
      }
      this.snapshots.codex = res.snapshot;
      collectedWorkspaces.push(...res.recentWorkspaces);
    } else if (agent === 'antigravity') {
      const res = await this.collectors.antigravity();
      res.snapshot.enabled = Boolean(settings.enabledAgents.antigravity);
      res.snapshot.activityState = this.getEffectiveState('antigravity', res.snapshot.activityState);
      this.snapshots.antigravity = res.snapshot;
      // The conversation list is authoritative: drop entries that are gone.
      for (const key of Array.from(this.sessions.keys())) {
        if (key.startsWith('agy-')) this.sessions.delete(key);
      }
      for (const s of res.sessions) {
        this.sessions.set(s.id, s);
      }
      collectedWorkspaces.push(...res.recentWorkspaces);
    } else if (agent === 'claude') {
      const res = await this.collectors.claude({
        fiveHourBudgetTokens: settings.claude5hBudgetTokens,
        sevenDayBudgetTokens: settings.claude7dBudgetTokens,
        oauthToken: settings.claudeOAuthToken
      });
      res.snapshot.enabled = Boolean(settings.enabledAgents.claude);
      res.snapshot.activityState = this.getEffectiveState('claude', res.snapshot.activityState);
      this.snapshots.claude = res.snapshot;
      collectedWorkspaces.push(...res.recentWorkspaces);
    } else if (agent === 'dsh') {
      const snap = this.collectors.dsh({
        ceilingCny: settings.dshCeilingCny,
        enabled: settings.enabledAgents.dsh
      });
      this.snapshots.dsh = snap;
    }
  }

  private afterCollect(agent: AgentId, collectedWorkspaces: string[]): void {
    if (collectedWorkspaces.length > 0) {
      const merged = new Set([...collectedWorkspaces, ...this.recentWorkspaces]);
      this.recentWorkspaces = Array.from(merged).slice(0, 15);
      for (const ws of collectedWorkspaces.slice(0, 5)) {
        const name = path.basename(ws) || ws;
        this.db.ensureChannel(this.normalizeChannelId(ws), `#${name}`, ws);
      }
    }

    // Low quota check (<15%). Alert once per dip: re-arm only after the agent
    // recovers above 20%, so a dismissed toast doesn't come back on every log write.
    const currentSnap = this.snapshots[agent];
    const pct = currentSnap.bottleneckPercent;
    if (pct !== null && pct >= LOW_QUOTA_REARM_PERCENT) {
      this.lowQuotaAlerted.delete(agent);
    }
    if (
      currentSnap.enabled &&
      pct !== null &&
      pct < LOW_QUOTA_PERCENT &&
      !this.lowQuotaAlerted.has(agent) &&
      (!this.activeAlert || this.activeAlert.kind === 'completed')
    ) {
      this.lowQuotaAlerted.add(agent);
      this.pushAlert({
        id: `low-${agent}-${Math.floor(Date.now() / 600_000)}`,
        agent,
        kind: 'low_quota',
        title: `${currentSnap.displayName} 额度不足`,
        message:
          agent === 'dsh' && typeof currentSnap.balanceCny === 'number'
            ? `账户余额仅剩 ¥${currentSnap.balanceCny.toFixed(2)}`
            : `当前短板余量仅剩 ${pct.toFixed(1)}%`,
        createdAtMs: Date.now()
      });
    }

    this.pruneSessions();
    this.emitChange();
  }

  /** Hook and window sessions accumulate over days of uptime; keep the map bounded. */
  private pruneSessions(nowMs = Date.now()): void {
    for (const [key, s] of this.sessions) {
      if (key.startsWith('win-')) continue; // tied to live windows, pruned in updateHwndWindows
      if (nowMs - s.updatedAtMs > SESSION_MAX_AGE_MS) this.sessions.delete(key);
    }
    if (this.sessions.size > MAX_TRACKED_SESSIONS) {
      const oldestFirst = Array.from(this.sessions.entries())
        .filter(([key]) => !key.startsWith('win-'))
        .sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
      for (const [key] of oldestFirst.slice(0, Math.max(0, this.sessions.size - MAX_TRACKED_SESSIONS))) {
        this.sessions.delete(key);
      }
    }
  }

  private normalizeChannelId(workspacePath: string): string {
    return path.resolve(workspacePath).toLowerCase();
  }

  private getEffectiveState(agent: AgentId, collectorState: AgentActivityState): AgentActivityState {
    const h = this.hookStates[agent];
    if (h && Date.now() - h.updatedAtMs < 5 * 60_000) {
      if (h.state === 'waiting_approval' || h.state === 'running') {
        return h.state;
      }
    }
    return collectorState;
  }

  handleHookEvent(input: {
    agent: AgentId;
    event: 'running' | 'waiting_approval' | 'completed';
    cwd?: string;
    sessionId?: string;
    detail?: string;
  }): void {
    const now = Date.now();
    this.hookStates[input.agent] = {
      state: input.event,
      updatedAtMs: now,
      detail: input.detail
    };
    this.snapshots[input.agent].activityState = input.event === 'completed' ? 'idle' : input.event;

    const sessionId = input.sessionId || `${input.agent}-${input.cwd || 'default'}`;
    const matchedWin = this.findWindowForAgent(input.agent, input.cwd);
    this.sessions.set(sessionId, {
      id: sessionId,
      agent: input.agent,
      title: input.cwd ? path.basename(input.cwd) : `${input.agent} 会话`,
      workspacePath: input.cwd || null,
      status: input.event,
      updatedAtMs: now,
      hwnd: matchedWin?.hwnd,
      windowTitle: matchedWin?.title,
      detail: input.detail
    });

    if (input.cwd) {
      this.db.ensureChannel(this.normalizeChannelId(input.cwd), `#${path.basename(input.cwd)}`, input.cwd);
    }
    this.pruneSessions(now);

    const agentEnabled = Boolean(this.db.getSettings().enabledAgents[input.agent]);
    if (agentEnabled && input.event === 'waiting_approval') {
      this.pushAlert({
        id: `hook-${now}`,
        agent: input.agent,
        kind: 'waiting_approval',
        title: `${this.snapshots[input.agent].displayName} 等待权限确认`,
        message: input.detail || '请点击跳转窗口审批继续执行',
        workspacePath: input.cwd || null,
        hwnd: matchedWin?.hwnd,
        createdAtMs: now
      });
    } else if (agentEnabled && input.event === 'completed') {
      this.pushAlert({
        id: `done-${now}`,
        agent: input.agent,
        kind: 'completed',
        title: `${this.snapshots[input.agent].displayName} 回合已完成`,
        message: input.detail || '任务输出已就绪',
        workspacePath: input.cwd || null,
        hwnd: matchedWin?.hwnd,
        createdAtMs: now
      });
      this.scheduleAgentRefresh(input.agent, 2500);
    }

    this.emitChange();
  }

  updateHwndWindows(windows: HwndWindowEntry[]): void {
    this.hwndWindows = windows;
    const liveWinKeys = new Set(windows.map(w => `win-${w.hwnd}`));
    for (const key of Array.from(this.sessions.keys())) {
      if (key.startsWith('win-') && !liveWinKeys.has(key)) {
        this.sessions.delete(key);
      }
    }
    // Also synthesize active sessions for open agent windows if not already present
    for (const w of windows) {
      if (!w.agentHint || w.agentHint === 'terminal' || w.agentHint === 'vscode') continue;
      const key = `win-${w.hwnd}`;
      if (!this.sessions.has(key)) {
        this.sessions.set(key, {
          id: key,
          agent: w.agentHint,
          title: w.title,
          workspacePath: null,
          status: 'idle',
          updatedAtMs: Date.now(),
          pid: w.pid,
          hwnd: w.hwnd,
          windowTitle: w.title
        });
      } else {
        const existing = this.sessions.get(key)!;
        existing.title = w.title;
        existing.windowTitle = w.title;
      }
    }
  }

  findWindowForAgent(agent: AgentId, cwd?: string | null): HwndWindowEntry | undefined {
    const base = cwd ? path.basename(cwd).toLowerCase() : '';
    const candidates = this.hwndWindows.filter(w => {
      const t = w.title.toLowerCase();
      const p = w.processName.toLowerCase();
      if (agent === 'claude') return p.includes('claude') || t.includes('claude');
      if (agent === 'codex') return p.includes('codex') || t.includes('codex');
      if (agent === 'antigravity') return p.includes('antigravity') || t.includes('antigravity');
      return false;
    });
    if (base) {
      const byCwd = candidates.find(w => w.title.toLowerCase().includes(base));
      if (byCwd) return byCwd;
    }
    return candidates[0];
  }

  pushAlert(alert: AlertToast): void {
    this.activeAlert = alert;
    if (this.alertTimer) clearTimeout(this.alertTimer);
    this.alertTimer = null;
    // "Turn finished" is informational: let it go away by itself. Left up, it also
    // blocked every later low-quota warning until someone closed it.
    if (alert.kind === 'completed') {
      this.alertTimer = setTimeout(() => {
        this.alertTimer = null;
        if (this.activeAlert?.id === alert.id) this.dismissAlert();
      }, COMPLETED_ALERT_MS);
      this.alertTimer.unref?.();
    }
    this.emitChange();
  }

  dismissAlert(): void {
    if (this.alertTimer) clearTimeout(this.alertTimer);
    this.alertTimer = null;
    this.activeAlert = null;
    this.emitChange();
  }

  getSnapshots(): Record<AgentId, AgentQuotaSnapshot> {
    return this.snapshots;
  }

  getSessions(): ActiveSessionInfo[] {
    const list = Array.from(this.sessions.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return list.slice(0, 12);
  }

  getRecentWorkspaces(): string[] {
    return this.recentWorkspaces;
  }

  getActiveAlert(): AlertToast | null {
    return this.activeAlert;
  }
}
