import type { AgentId } from '../../shared/agents';
import type { ActivityState, DesktopWindow, LiveSession } from '../../shared/domain';
import { baseName } from '../../shared/format';
import { HOUR, MINUTE } from '../../shared/time';
import { ChangeEmitter } from '../emitter';

const KEEP_MS = 24 * HOUR;
const RUNNING_FOR: Record<LiveSession['origin'], number> = {
  log: 5 * MINUTE,
  window: 5 * MINUTE,
  daemon: 5 * MINUTE,
  // Hooks announce the end of a turn, so silence in between is normal.
  hook: 30 * MINUTE
};
const WAITING_FOR = 30 * MINUTE;
/** Events older than this are history being read, not something happening now. */
const LIVE_WITHIN = 2 * MINUTE;

export interface SessionInput {
  agent: AgentId;
  id: string;
  atMs: number;
  status: ActivityState;
  origin: LiveSession['origin'];
  workspacePath: string | null;
  title?: string | null;
  detail?: string;
}

interface Tracked extends LiveSession {
  turnStartedMs: number | null;
}

export interface SessionEvents {
  waiting?(session: LiveSession): void;
  /** The session moved on, so whatever it was waiting for has been dealt with. */
  resumed?(session: LiveSession): void;
  turnDone?(session: LiveSession, durationMs: number, lastWords: string | null): void;
}

/** Merges what logs, hooks, the Antigravity daemon and open windows say into one list of sessions. */
export class SessionTracker extends ChangeEmitter {
  private readonly sessions = new Map<string, Tracked>();
  private windows: DesktopWindow[] = [];

  constructor(
    private readonly events: SessionEvents = {},
    private readonly now: () => number = Date.now
  ) {
    super();
  }

  update(input: SessionInput): void {
    const now = this.now();
    if (input.atMs < now - KEEP_MS) return;
    const key = `${input.agent}:${input.id}`;
    const prev = this.sessions.get(key);
    if (prev && input.atMs < prev.updatedAtMs) return;

    const before = prev ? this.settled(prev, now).status : 'idle';
    const next: Tracked = {
      id: input.id,
      agent: input.agent,
      title: input.title || prev?.title || (input.workspacePath ? baseName(input.workspacePath) : input.agent),
      workspacePath: input.workspacePath ?? prev?.workspacePath ?? null,
      status: input.status,
      updatedAtMs: input.atMs,
      // Once a session has hooks, its log lines must not downgrade how long silence is tolerated.
      origin: prev?.origin === 'hook' ? 'hook' : input.origin,
      detail: input.status === 'idle' ? undefined : input.detail,
      turnStartedMs:
        input.status === 'idle' ? null : before === 'idle' ? input.atMs : (prev?.turnStartedMs ?? input.atMs)
    };
    this.sessions.set(key, next);

    if (now - input.atMs <= LIVE_WITHIN) {
      if (input.status === 'waiting' && prev?.status !== 'waiting') this.events.waiting?.(this.expose(next));
      if (input.status !== 'waiting' && prev?.status === 'waiting') this.events.resumed?.(this.expose(next));
      if (input.status === 'idle' && prev?.turnStartedMs != null && prev.status !== 'idle') {
        this.events.turnDone?.(this.expose(next), input.atMs - prev.turnStartedMs, input.detail ?? null);
      }
    }
    this.changed();
  }

  setWindows(windows: DesktopWindow[]): void {
    const key = (w: DesktopWindow[]) => w.map(x => `${x.hwnd}|${x.title}`).join('\n');
    const same = key(windows) === key(this.windows);
    this.windows = windows;
    if (!same) this.changed();
  }

  activity(agent: AgentId): ActivityState {
    let out: ActivityState = 'idle';
    for (const s of this.sessions.values()) {
      if (s.agent !== agent) continue;
      const { status } = this.settled(s, this.now());
      if (status === 'waiting') return 'waiting';
      if (status === 'running') out = 'running';
    }
    return out;
  }

  lastSeen(agent: AgentId): number {
    let at = 0;
    for (const s of this.sessions.values()) if (s.agent === agent) at = Math.max(at, s.updatedAtMs);
    return at;
  }

  list(limit = 12): LiveSession[] {
    const now = this.now();
    const rank: Record<ActivityState, number> = { waiting: 0, running: 1, idle: 2 };
    const out: LiveSession[] = [];
    for (const [key, s] of this.sessions) {
      if (s.updatedAtMs < now - KEEP_MS) this.sessions.delete(key);
      else out.push(this.expose(this.settled(s, now)));
    }
    // An agent app that is open but has no known session still deserves a way to jump to it.
    for (const w of this.windows) {
      const agent = agentOfProcess(w.processName);
      if (!agent || out.some(s => s.agent === agent || s.hwnd === w.hwnd)) continue;
      out.push({
        id: `window-${w.hwnd}`,
        agent,
        title: w.title,
        workspacePath: null,
        status: 'idle',
        updatedAtMs: now,
        origin: 'window',
        hwnd: w.hwnd
      });
    }
    return out.sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAtMs - a.updatedAtMs).slice(0, limit);
  }

  findWindow(agent: AgentId, workspacePath: string | null): DesktopWindow | null {
    return matchWindow(this.windows, agent, workspacePath);
  }

  /** A session that went silent is not running any more, even if nobody said so. */
  private settled(s: Tracked, now: number): Tracked {
    const age = now - s.updatedAtMs;
    if (s.status === 'waiting' && age > WAITING_FOR) return { ...s, status: 'idle', detail: undefined };
    if (s.status === 'running' && age > RUNNING_FOR[s.origin]) return { ...s, status: 'idle', detail: undefined };
    return s;
  }

  private expose({ turnStartedMs: _, ...s }: Tracked): LiveSession {
    return { ...s, hwnd: this.findWindow(s.agent, s.workspacePath)?.hwnd };
  }
}

const HOSTS = /^(windowsterminal|wezterm|alacritty|conhost|powershell|pwsh|cmd|code|code - insiders|cursor|windsurf|idea64|pycharm64|webstorm64)$/i;
const BROWSERS = /^(chrome|msedge|firefox|brave|opera|vivaldi|arc|zen|explorer)$/i;

export function agentOfProcess(processName: string): AgentId | null {
  const name = processName.toLowerCase();
  if (name.startsWith('claude')) return 'claude';
  if (name.startsWith('codex')) return 'codex';
  if (name.startsWith('antigravity')) return 'antigravity';
  return null;
}

/** The window most likely to show this session: its own app, or a terminal/editor titled after the folder. */
export function matchWindow(windows: DesktopWindow[], agent: AgentId, workspacePath: string | null): DesktopWindow | null {
  const folder = workspacePath ? baseName(workspacePath).toLowerCase() : '';
  let best: { score: number; window: DesktopWindow } | null = null;
  for (const window of windows) {
    if (BROWSERS.test(window.processName)) continue;
    const title = window.title.toLowerCase();
    const ownApp = agentOfProcess(window.processName) === agent;
    const host = HOSTS.test(window.processName);
    if (!ownApp && !host) continue;
    const inFolder = folder.length > 1 && title.includes(folder);
    const named = title.includes(agent);
    const score = (inFolder ? 4 : 0) + (ownApp ? 3 : 0) + (host && named ? 2 : 0);
    // A bare terminal with neither the folder nor the agent in its title could be anything.
    if (score >= 2 && score > (best?.score ?? 0)) best = { score, window };
  }
  return best?.window ?? null;
}
