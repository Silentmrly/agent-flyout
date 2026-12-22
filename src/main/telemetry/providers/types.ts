import type { AgentId } from '../../../shared/agents';
import type { AppSettings, Balance, LiveSession, QuotaSource, QuotaWindow } from '../../../shared/domain';
import type { UsageLedger, UsageRecord } from '../ledger';

export interface QuotaReading {
  source: QuotaSource;
  atMs: number;
  planLabel: string | null;
  windows: QuotaWindow[];
  balance?: Balance | null;
  sessions?: LiveSession[];
  workspaces?: string[];
  usage?: UsageRecord[];
}

export interface ReadContext {
  homeDir: string;
  nowMs: number;
  settings: AppSettings;
  claudeToken: string | null;
  ledger: UsageLedger;
  /** Latest limits seen in the agent's own logs, if it writes any. */
  fromLogs: QuotaReading | null;
}

/**
 * `read` asks the authoritative source and throws a user-readable Error when it cannot answer.
 * Returning null means "there is nothing to ask" (not configured), which is not a failure.
 */
export interface QuotaProvider {
  agent: AgentId;
  /** How often to ask while the agent is being used / not used. */
  activeEveryMs: number;
  idleEveryMs: number;
  read(ctx: ReadContext): Promise<QuotaReading | null>;
  fallback?(ctx: ReadContext): QuotaReading | null;
}

export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super('查询太频繁，稍后自动重试');
  }
}

export const percent = (n: number): number => Math.round(Math.min(100, Math.max(0, n)) * 10) / 10;

/** A window whose reset time has passed is full again, whatever the old reading said. */
export function rollForward(windows: QuotaWindow[], nowMs: number): QuotaWindow[] {
  return windows.map(w =>
    w.resetsAtMs !== null && w.resetsAtMs <= nowMs && w.windowMinutes !== null
      ? { ...w, remainingPercent: 100, resetsAtMs: null }
      : w
  );
}
