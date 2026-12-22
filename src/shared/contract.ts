/** Everything the windows can ask of the main process, in one typed table. */
import type { AgentId, WorkerId } from './agents';
import type {
  AppSettings,
  GitGlance,
  LedgerReport,
  McpReport,
  McpServerConfig,
  MountStatus,
  NetHealth,
  NewTask,
  PromptTemplate,
  SettingsView,
  ThreadDetail,
  ViewState,
  Workspace
} from './domain';

export type DeckView = 'now' | 'tasks' | 'ledger' | 'wiring' | 'settings';

export interface Navigate {
  view?: DeckView;
  threadId?: string;
  /** Open the composer, ready to type. */
  compose?: boolean;
}

export interface Calls {
  'state.get': { in: void; out: ViewState };
  'quota.refresh': { in: void; out: void };

  'attention.dismiss': { in: { id: string }; out: void };
  'attention.dismissAll': { in: void; out: void };
  'session.focus': { in: { agent: AgentId; workspacePath: string | null; hwnd?: string }; out: boolean };
  'agent.launch': { in: { agent: WorkerId; workspacePath: string | null }; out: void };

  'task.submit': { in: NewTask; out: { threadId: string } };
  'thread.get': { in: { threadId: string }; out: ThreadDetail | null };
  'thread.delete': { in: { threadId: string }; out: void };
  'thread.resume': { in: { threadId: string }; out: boolean };
  'run.abort': { in: { runId: string }; out: boolean };
  'run.abortAll': { in: void; out: number };
  'run.retry': { in: { runId: string }; out: boolean };
  'workspace.pick': { in: void; out: Workspace | null };
  'workspace.read': { in: { workspaceId: string }; out: void };
  'lock.release': { in: { workspacePath: string }; out: void };
  'prompts.list': { in: void; out: PromptTemplate[] };
  'prompts.save': { in: PromptTemplate[]; out: PromptTemplate[] };
  'git.glance': { in: { path: string }; out: GitGlance };

  'ledger.report': { in: { days: number }; out: LedgerReport };

  'mcp.report': { in: void; out: McpReport };
  'mcp.toggle': { in: { agent: WorkerId; name: string; on: boolean }; out: McpReport };
  'mcp.save': { in: { config: McpServerConfig; targets: WorkerId[] }; out: McpReport };
  'mcp.remove': { in: { name: string }; out: McpReport };
  'mount.apply': { in: { agents?: WorkerId[] }; out: MountStatus };
  'mount.remove': { in: { agents?: WorkerId[] }; out: MountStatus };
  'mount.refresh': { in: void; out: MountStatus };
  'net.probe': { in: void; out: NetHealth };

  'settings.update': { in: Partial<AppSettings>; out: SettingsView };
  'settings.setClaudeToken': { in: { token: string | null }; out: SettingsView };

  'strip.size': { in: { width: number; height: number; barHeight: number }; out: void };
  'strip.hover': { in: { over: boolean }; out: void };
  'strip.drag': { in: { phase: 'start' | 'move' | 'end' }; out: void };
  'strip.menu': { in: void; out: void };
  'deck.open': { in: Navigate; out: void };
  'deck.toggle': { in: void; out: void };
  'deck.hide': { in: void; out: void };
  'app.copy': { in: { text: string }; out: void };
  'app.openPath': { in: { path: string }; out: void };
  'app.quit': { in: void; out: void };
}

export interface Events {
  state: ViewState;
  navigate: Navigate;
}

export type CallName = keyof Calls;
export type Handlers = { [K in CallName]: (input: Calls[K]['in']) => Calls[K]['out'] | Promise<Calls[K]['out']> };

/** Errors cross the process boundary as data, so the message arrives without Electron's prefix. */
export type Reply = { ok: true; value: unknown } | { ok: false; error: string };

export interface Bridge {
  invoke(name: string, input: unknown): Promise<Reply>;
  on(event: string, cb: (payload: unknown) => void): () => void;
}
