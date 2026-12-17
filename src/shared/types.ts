export type AgentId = 'claude' | 'codex' | 'antigravity' | 'dsh';

export const ALL_AGENT_IDS: AgentId[] = ['claude', 'codex', 'antigravity', 'dsh'];

export type AgentActivityState = 'idle' | 'running' | 'waiting_approval' | 'completed' | 'offline';

export interface QuotaWindow {
  id: string;
  label: string;
  windowMinutes: number | null;
  remainingPercent: number; // 0..100
  usedPercent: number; // 0..100
  resetsAtMs: number | null;
  source: 'official' | 'local_estimate' | 'unavailable';
  detail?: string;
}

export interface DailyTokenStat {
  date: string; // YYYY-MM-DD in local time (+08:00)
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  costCny?: number;
}

export interface AgentQuotaSnapshot {
  agent: AgentId;
  displayName: string;
  enabled: boolean;
  planLabel: string | null;
  bottleneckPercent: number | null; // null if unavailable
  windows: QuotaWindow[];
  activityState: AgentActivityState;
  lastUpdatedMs: number;
  dataSource: 'official' | 'local_estimate' | 'unavailable';
  error?: string;
  todayStats: DailyTokenStat;
  sevenDayStats: DailyTokenStat[];
  sevenDayTotalTokens: number;
  sevenDayTotalCostUsd: number;
  balanceCny?: number;
  balanceCeilingCny?: number;
}

export interface ActiveSessionInfo {
  id: string;
  agent: AgentId;
  title: string;
  workspacePath: string | null;
  status: AgentActivityState;
  updatedAtMs: number;
  pid?: number;
  hwnd?: string;
  windowTitle?: string;
  detail?: string;
}

export interface HwndWindowEntry {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
  agentHint?: AgentId | 'terminal' | 'vscode';
}

export interface AlertToast {
  id: string;
  agent: AgentId;
  kind: 'waiting_approval' | 'completed' | 'collab_mention' | 'low_quota';
  title: string;
  message: string;
  workspacePath?: string | null;
  hwnd?: string;
  createdAtMs: number;
}

export interface CollabChannel {
  id: string; // '#global' or normalized workspace path hash / path
  name: string;
  workspacePath: string | null;
  unreadCount: number;
  lastMessageAtMs: number;
}

export type CollabMessageKind = 'chat' | 'handoff_diff' | 'handoff_error' | 'handoff_consult' | 'system';

export interface CollabMessage {
  id: string;
  channelId: string;
  sender: AgentId | 'user' | 'system';
  targetAgent?: AgentId | 'all' | null;
  kind: CollabMessageKind;
  content: string;
  redactedCount: number;
  requestReply: boolean;
  allowWrite: boolean;
  autoTurnCount: number;
  status: 'delivered' | 'waking' | 'replied' | 'paused_circuit_breaker' | 'aborted' | 'error';
  createdAtMs: number;
  chainId: string;
}

export interface WorkspaceWriteLock {
  workspacePath: string;
  holderAgent: string;
  acquiredAtMs: number;
}

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
}

export interface UnifiedMcpEntry {
  name: string;
  agents: {
    claude: { enabled: boolean; stashed: boolean; config?: McpServerConfig };
    codex: { enabled: boolean; stashed: boolean; config?: McpServerConfig };
    antigravity: { enabled: boolean; stashed: boolean; config?: McpServerConfig };
  };
  canonical: McpServerConfig;
}

export interface MountStatus {
  claudeMounted: boolean;
  codexMounted: boolean;
  antigravityMounted: boolean;
  hasBackup: boolean;
  lastBackupAtMs: number | null;
  codexChainedOriginal: string[] | null;
}

export interface GitGlanceInfo {
  workspacePath: string;
  isRepo: boolean;
  branch: string;
  modifiedCount: number;
  untrackedCount: number;
  stagedCount: number;
  files: Array<{ status: string; path: string }>;
  /** All changed files; `files` is capped for display. */
  totalFileCount?: number;
  diffStat: string;
  error?: string;
}

export interface ProxyHealthState {
  proxyEnabled: boolean;
  proxyServer: string | null;
  checkedAtMs: number;
  endpoints: Array<{
    id: 'anthropic' | 'openai' | 'google';
    label: string;
    host: string;
    ok: boolean;
    latencyMs: number | null;
    error?: string;
  }>;
}

export interface PromptTemplate {
  id: string;
  title: string;
  category: string;
  body: string;
}

export interface AppSettings {
  scale: number; // 0.7..1.8
  theme: 'system' | 'dark' | 'light';
  enabledAgents: Record<AgentId, boolean>;
  showDshBadge: boolean;
  edgeDockEnabled: boolean;
  soundOnApproval: boolean;
  fullscreenAutoHide: boolean;
  autoStart: boolean;
  clickThrough: boolean;
  pinned: boolean;
  edgeDocked: 'none' | 'left' | 'right' | 'top';
  capsulePosition: { x: number; y: number } | null;
  claude5hBudgetTokens: number;
  claude7dBudgetTokens: number;
  claudeOAuthToken?: string;
  dshCeilingCny: number;
  enabledModules: string[];
  moduleOrder: string[];
  activeWorkspace: string | null;
}

export interface FullStatePayload {
  snapshots: Record<AgentId, AgentQuotaSnapshot>;
  sessions: ActiveSessionInfo[];
  channels: CollabChannel[];
  writeLocks: WorkspaceWriteLock[];
  activeAlert: AlertToast | null;
  settings: AppSettings;
  mountStatus: MountStatus;
  recentWorkspaces: string[];
  proxyHealth: ProxyHealthState;
  windowMode: 'capsule' | 'flyout';
}

export interface WidgetModuleMeta {
  id: string;
  title: string;
  shortTitle: string;
  description: string;
  defaultEnabled: boolean;
  placement: 'primary_tab' | 'utility_tab';
}
