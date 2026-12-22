import type { AgentId, WorkerId } from './agents';
import type { AgentForecast, Recommendation } from './forecast';

/* ------------------------------------------------------------------ quota */

export interface QuotaWindow {
  id: string;
  label: string;
  /** Length of one refill cycle, null when unknown or not cyclic (a balance). */
  windowMinutes: number | null;
  remainingPercent: number;
  resetsAtMs: number | null;
  /** Independent quota pools (e.g. Gemini vs. third-party models). Undefined = applies to every pool. */
  pool?: string;
  /** Shown for information, never treated as the agent's limiting window (e.g. a per-model sub-limit). */
  advisory?: boolean;
}

/** official = read from the vendor; estimate = derived from local logs; none = nothing to show. */
export type QuotaSource = 'official' | 'estimate' | 'none';

export type ActivityState = 'idle' | 'running' | 'waiting';

export interface Balance {
  cny: number;
  ceilingCny: number;
}

export interface TokenTotals {
  input: number;
  cached: number;
  output: number;
  total: number;
  costUsd: number;
}

export interface AgentSnapshot {
  agent: AgentId;
  enabled: boolean;
  planLabel: string | null;
  source: QuotaSource;
  /** The last official reading is being kept because the latest refresh failed. */
  stale: boolean;
  /** When the quota reading was taken; 0 = never. */
  readAtMs: number;
  windows: QuotaWindow[];
  balance: Balance | null;
  activity: ActivityState;
  error: string | null;
  today: TokenTotals;
  week: TokenTotals;
  forecast: AgentForecast;
}

/* --------------------------------------------------------------- sessions */

export interface LiveSession {
  id: string;
  agent: AgentId;
  title: string;
  workspacePath: string | null;
  status: ActivityState;
  updatedAtMs: number;
  origin: 'log' | 'hook' | 'window' | 'daemon';
  detail?: string;
  hwnd?: string;
}

export interface DesktopWindow {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
}

/* -------------------------------------------------------------- attention */

export type AttentionKind =
  | 'approval' // an agent is blocked on a human
  | 'breaker' // automatic agent-to-agent loop was stopped
  | 'task_failed'
  | 'quota_low'
  | 'quota_forecast'
  | 'mention'
  | 'task_done'
  | 'turn_done';

export interface AttentionItem {
  id: string;
  /** Stable identity: pushing the same key again updates the item in place. */
  key: string;
  kind: AttentionKind;
  /** act = nothing moves until the user does something. */
  severity: 'act' | 'info';
  agent: AgentId;
  title: string;
  message: string;
  workspacePath: string | null;
  threadId?: string;
  hwnd?: string;
  createdAtMs: number;
}

/* ------------------------------------------------------- threads and runs */

export interface Workspace {
  id: string;
  name: string;
  path: string | null;
  unread: number;
  lastActivityMs: number;
}

export type MessageKind = 'chat' | 'diff' | 'context' | 'system';
export type Participant = WorkerId | 'user' | 'system';

export interface BoardMessage {
  id: string;
  threadId: string;
  workspaceId: string;
  sender: Participant;
  target: WorkerId | 'all' | null;
  kind: MessageKind;
  content: string;
  redactedCount: number;
  wantsReply: boolean;
  allowWrite: boolean;
  /** Consecutive automatic hops since a human last spoke in the thread. Computed by the server. */
  autoTurn: number;
  createdAtMs: number;
}

/** advise = read-only; write = may edit files while holding the workspace lock. */
export type RunMode = 'advise' | 'write';
export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'aborted' | 'handoff' | 'held';

export interface TaskRun {
  id: string;
  threadId: string;
  workspaceId: string;
  messageId: string;
  replyId: string | null;
  agent: WorkerId;
  mode: RunMode;
  status: RunStatus;
  startedAtMs: number;
  endedAtMs: number | null;
  error: string | null;
  /** Router picked the agent, so it may hand over to another one if this one hits its limit. */
  auto: boolean;
  /** Last lines of live output. Never persisted. */
  tail?: string;
}

export type ThreadStatus = 'running' | 'held' | 'failed' | 'open';

export interface ThreadSummary {
  id: string;
  workspaceId: string;
  title: string;
  status: ThreadStatus;
  participants: Participant[];
  messageCount: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ThreadDetail {
  summary: ThreadSummary;
  messages: BoardMessage[];
  runs: TaskRun[];
}

export interface WriteLock {
  workspacePath: string;
  holder: string;
  acquiredAtMs: number;
}

export interface NewTask {
  workspaceId: string;
  target: WorkerId | 'all' | 'auto';
  mode: RunMode;
  content: string;
  attachDiff: boolean;
  /** Continue an existing thread instead of opening one. */
  threadId?: string;
}

/* ----------------------------------------------------------------- ledger */

export interface LedgerDay {
  date: string;
  byAgent: Partial<Record<AgentId, TokenTotals>>;
}

export interface LedgerRow extends TokenTotals {
  key: string;
  label: string;
  agent: AgentId | null;
}

export interface LedgerReport {
  days: number;
  daily: LedgerDay[];
  totals: TokenTotals;
  previousTotals: TokenTotals;
  byProject: LedgerRow[];
  byModel: LedgerRow[];
  /** [weekday 0=Mon][hour 0-23] token totals in local time. */
  rhythm: number[][];
  firstRecordMs: number | null;
}

/* ----------------------------------------------------------- integrations */

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpAgentSlot {
  state: 'on' | 'parked' | 'absent';
}

export interface McpEntry {
  name: string;
  config: McpServerConfig;
  slots: Record<WorkerId, McpAgentSlot>;
}

export interface McpReport {
  entries: McpEntry[];
  /** Config files that could not be parsed. They are never written to. */
  problems: Partial<Record<WorkerId, string>>;
}

export interface MountTarget {
  agent: WorkerId;
  state: 'mounted' | 'outdated' | 'absent' | 'blocked';
  files: string[];
  detail?: string;
}

export interface MountStatus {
  targets: MountTarget[];
  nodeAvailable: boolean;
  lastBackupAtMs: number | null;
  chainedNotify: string[] | null;
}

export interface GitGlance {
  path: string;
  ok: boolean;
  error?: string;
  branch: string;
  staged: number;
  modified: number;
  untracked: number;
  insertions: number;
  deletions: number;
  files: Array<{ status: string; path: string }>;
}

export interface NetEndpoint {
  id: string;
  label: string;
  host: string;
  ok: boolean;
  latencyMs: number | null;
  error?: string;
}

export interface NetHealth {
  proxy: string | null;
  checkedAtMs: number;
  endpoints: NetEndpoint[];
}

export interface PromptTemplate {
  id: string;
  title: string;
  body: string;
}

/* --------------------------------------------------------------- settings */

export type DockSide = 'none' | 'left' | 'right' | 'top';
export type ThemeChoice = 'system' | 'dark' | 'light';

export interface AppSettings {
  scale: number;
  theme: ThemeChoice;
  enabledAgents: Record<AgentId, boolean>;
  edgeDockEnabled: boolean;
  soundOnApproval: boolean;
  fullscreenAutoHide: boolean;
  autoStart: boolean;
  clickThrough: boolean;
  /** Keep the main window above other windows. */
  pinned: boolean;
  edgeDocked: DockSide;
  capsulePosition: { x: number; y: number } | null;
  deckBounds: { x: number; y: number; width: number; height: number } | null;
  claude5hBudgetTokens: number;
  claude7dBudgetTokens: number;
  dshCeilingCny: number;
  activeWorkspace: string | null;
  failover: boolean;
}

/** What the renderer is allowed to know: secrets are reduced to a boolean. */
export interface SettingsView extends AppSettings {
  claudeTokenSet: boolean;
}

/* ------------------------------------------------------------- view state */

export interface IndexProgress {
  busy: boolean;
  done: number;
  total: number;
}

export interface ViewState {
  agents: Record<AgentId, AgentSnapshot>;
  recommendation: Recommendation;
  attention: AttentionItem[];
  /** The one item the strip should surface right now. */
  popup: AttentionItem | null;
  sessions: LiveSession[];
  workspaces: Workspace[];
  threads: ThreadSummary[];
  activeRuns: TaskRun[];
  locks: WriteLock[];
  settings: SettingsView;
  mount: MountStatus;
  net: NetHealth;
  index: IndexProgress;
  /** `tab` = docked to an edge and folded into a sliver. */
  strip: { form: 'bar' | 'tab'; side: DockSide; popupAbove: boolean };
  version: string;
}
