/** The four agents this app understands. Everything agent-specific that is *data* lives here. */
export type AgentId = 'claude' | 'codex' | 'antigravity' | 'dsh';

/** Agents that can be handed a task / own an MCP config. DSH is a metered balance only. */
export type WorkerId = 'claude' | 'codex' | 'antigravity';

export interface AgentDescriptor {
  id: AgentId;
  name: string;
  vendor: string;
  /** Categorical chart colour. Validated as a set for CVD separation; never reused for status. */
  color: string;
  /** `window` = refilling percentage quota, `balance` = prepaid money. */
  billing: 'window' | 'balance';
  worker: boolean;
}

export const AGENTS: Record<AgentId, AgentDescriptor> = {
  claude: { id: 'claude', name: 'Claude', vendor: 'Anthropic', color: '#d9622b', billing: 'window', worker: true },
  codex: { id: 'codex', name: 'Codex', vendor: 'OpenAI', color: '#0f9b76', billing: 'window', worker: true },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    color: '#3f6bf0',
    billing: 'window',
    worker: true
  },
  dsh: { id: 'dsh', name: 'DSH', vendor: 'DeepSeek', color: '#a24bc4', billing: 'balance', worker: false }
};

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[];
export const WORKER_IDS: WorkerId[] = ['claude', 'codex', 'antigravity'];

export function isAgentId(v: unknown): v is AgentId {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(AGENTS, v);
}

export function isWorkerId(v: unknown): v is WorkerId {
  return isAgentId(v) && AGENTS[v].worker;
}
