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

  constructor(private readonly db: AppDatabase) {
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

  async refreshAgent(agent: AgentId): Promise<void> {
    const settings = this.db.getSettings();
    const collectedWorkspaces: string[] = [];

    if (agent === 'codex') {
      const res = await collectCodexSnapshot();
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
      const res = await collectAntigravitySnapshot();
      res.snapshot.enabled = Boolean(settings.enabledAgents.antigravity);
      res.snapshot.activityState = this.getEffectiveState('antigravity', res.snapshot.activityState);
      this.snapshots.antigravity = res.snapshot;
      for (const s of res.sessions) {
        this.sessions.set(s.id, s);
      }
      collectedWorkspaces.push(...res.recentWorkspaces);
    } else if (agent === 'claude') {
      const res = await collectClaudeSnapshot({
        fiveHourBudgetTokens: settings.claude5hBudgetTokens,
        sevenDayBudgetTokens: settings.claude7dBudgetTokens,
        oauthToken: settings.claudeOAuthToken
      });
      res.snapshot.enabled = Boolean(settings.enabledAgents.claude);
      res.snapshot.activityState = this.getEffectiveState('claude', res.snapshot.activityState);
      this.snapshots.claude = res.snapshot;
      collectedWorkspaces.push(...res.recentWorkspaces);
    } else if (agent === 'dsh') {
      const snap = collectDshSnapshot({
        ceilingCny: settings.dshCeilingCny,
        enabled: settings.enabledAgents.dsh
      });
      this.snapshots.dsh = snap;
    }

    if (collectedWorkspaces.length > 0) {
      const merged = new Set([...collectedWorkspaces, ...this.recentWorkspaces]);
      this.recentWorkspaces = Array.from(merged).slice(0, 15);
      for (const ws of collectedWorkspaces.slice(0, 5)) {
        const name = path.basename(ws) || ws;
        this.db.ensureChannel(this.normalizeChannelId(ws), `#${name}`, ws);
      }
    }

    // Low quota check (<15%)
    const currentSnap = this.snapshots[agent];
    if (
      currentSnap.enabled &&
      currentSnap.bottleneckPercent !== null &&
      currentSnap.bottleneckPercent < 15 &&
      !this.activeAlert
    ) {
      this.pushAlert({
        id: `low-${agent}-${Math.floor(Date.now() / 600_000)}`,
        agent,
        kind: 'low_quota',
        title: `${currentSnap.displayName} 额度不足`,
        message:
          agent === 'dsh' && typeof currentSnap.balanceCny === 'number'
            ? `账户余额仅剩 ¥${currentSnap.balanceCny.toFixed(2)}`
            : `当前短板余量仅剩 ${currentSnap.bottleneckPercent.toFixed(1)}%`,
        createdAtMs: Date.now()
      });
    }

    this.emitChange();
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
    this.emitChange();
  }

  dismissAlert(): void {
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
