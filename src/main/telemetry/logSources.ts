/**
 * How each agent's local JSONL logs are read. A source sees every line exactly once, in order,
 * and keeps whatever it needs to remember between lines in `state` (persisted with the file offset).
 */
import path from 'node:path';
import type { AgentId } from '../../shared/agents';
import type { ActivityState, QuotaWindow } from '../../shared/domain';
import { normalizeCodexRateLimits } from './providers/codex';
import type { UsageRecord } from './ledger';

type Json = Record<string, unknown>;

export interface SessionSignal {
  id: string;
  atMs: number;
  status: ActivityState;
  workspacePath: string | null;
  title: string | null;
  detail?: string;
}

export interface LogSink {
  usage(record: UsageRecord): void;
  workspace(path: string, atMs: number): void;
  session(signal: SessionSignal): void;
  quota(reading: { atMs: number; planLabel: string | null; windows: QuotaWindow[] }): void;
}

export interface LineContext {
  /** Stable identity of the line: file plus byte offset. */
  key: string;
  file: string;
  mtimeMs: number;
  state: Json;
}

export interface LogSource {
  agent: AgentId;
  root(homeDir: string): string;
  accepts(file: string): boolean;
  parse(line: string, ctx: LineContext, sink: LogSink): void;
}

const obj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined);
const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function readTime(raw: unknown, fallback: number): number {
  const ms = raw ? Date.parse(String(raw)) : NaN;
  return Number.isFinite(ms) ? ms : fallback;
}

function toTitle(text: string): string | null {
  const flat = text.replace(/\s+/g, ' ').trim();
  // Injected context (<system-reminder>, "# AGENTS.md instructions", …) is not what the person asked.
  if (!flat || /^[<#\[]/.test(flat) || flat.startsWith('Caveat:')) return null;
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

/** Claude Desktop runs its own background sessions in here; they are not the user's projects. */
export function isInternalWorkspace(p: string): boolean {
  return /appdata[\\/]local[\\/]claude[\\/]data|scratch-workspaces/i.test(p);
}

const claude: LogSource = {
  agent: 'claude',
  root: home => path.join(home, '.claude', 'projects'),
  accepts: file => file.endsWith('.jsonl'),
  parse(line, ctx, sink) {
    const hasUsage = line.includes('"usage"');
    // Large lines without usage are tool results. Parsing them costs time and yields nothing.
    if (!hasUsage && line.length > 20_000) return;
    const row = JSON.parse(line) as Json;
    const atMs = readTime(row.timestamp, ctx.mtimeMs);
    const cwd = str(row.cwd);
    if (cwd && !isInternalWorkspace(cwd)) {
      ctx.state.cwd = cwd;
      sink.workspace(cwd, atMs);
    }
    const project = str(ctx.state.cwd);
    const message = obj(row.message);
    const content = message?.content;
    const blocks = Array.isArray(content) ? (content.map(obj).filter(Boolean) as Json[]) : [];

    const usage = obj(message?.usage);
    if (usage && message?.model !== '<synthetic>') {
      sink.usage({
        // One API message is written as several lines while it streams; they share message.id.
        key: str(message?.id) || str(row.uuid) || ctx.key,
        atMs,
        model: str(message?.model) || 'claude',
        project,
        input: num(usage.input_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite: num(usage.cache_creation_input_tokens),
        output: num(usage.output_tokens)
      });
    }

    const id = str(row.sessionId);
    if (!id || !project) return;
    if (row.type === 'user' && !row.isMeta && !row.isSidechain) {
      const text = typeof content === 'string' ? content : str(blocks.find(b => b.type === 'text')?.text);
      const interrupted = text.startsWith('[Request interrupted');
      ctx.state.title = (interrupted ? null : toTitle(text)) ?? ctx.state.title ?? null;
      sink.session({
        id,
        atMs,
        status: interrupted ? 'idle' : 'running',
        workspacePath: project,
        title: str(ctx.state.title) || null
      });
    } else if (row.type === 'assistant') {
      const stop = str(message?.stop_reason);
      const tool = blocks.find(b => b.type === 'tool_use');
      const ended = !row.isSidechain && !tool && (stop === 'end_turn' || stop === 'stop_sequence');
      sink.session({
        id,
        atMs,
        status: ended ? 'idle' : 'running',
        workspacePath: project,
        title: str(ctx.state.title) || null,
        detail: tool ? `正在用 ${str(tool.name)}` : undefined
      });
    }
  }
};

const CODEX_APPROVAL = new Set(['exec_approval_request', 'apply_patch_approval_request']);
const CODEX_ENDED = new Set(['task_complete', 'turn_complete', 'turn_aborted']);

const codex: LogSource = {
  agent: 'codex',
  root: home => path.join(home, '.codex', 'sessions'),
  accepts: file => file.endsWith('.jsonl'),
  parse(line, ctx, sink) {
    if (line.length > 200_000 && !line.includes('"token_count"')) return;
    const row = JSON.parse(line) as Json;
    const payload = obj(row.payload) ?? {};
    const atMs = readTime(row.timestamp, ctx.mtimeMs);
    const { state } = ctx;

    if (row.type === 'session_meta' || row.type === 'turn_context') {
      if (str(payload.cwd)) {
        state.cwd = str(payload.cwd);
        sink.workspace(str(state.cwd), atMs);
      }
      if (row.type === 'session_meta' && str(payload.id)) state.id = str(payload.id);
      if (str(payload.model)) state.model = str(payload.model);
      return;
    }
    if (row.type !== 'event_msg') return;

    const type = str(payload.type);
    if (type === 'token_count') {
      const limits = obj(payload.rate_limits);
      const norm = normalizeCodexRateLimits(limits, atMs);
      // Some models report a separate limit of their own; only the shared one drives the display.
      const shared = !limits?.limit_id || limits.limit_id === 'codex';
      if (shared && norm.windows.length > 0) sink.quota({ atMs, ...norm });
      const delta = codexDelta(obj(payload.info), state);
      if (delta) {
        sink.usage({
          key: ctx.key,
          atMs,
          model: str(state.model) || 'codex',
          project: str(state.cwd),
          cacheWrite: 0,
          ...delta
        });
      }
      return;
    }

    if (type === 'user_message') state.title = toTitle(str(payload.message)) ?? state.title ?? null;
    if (!state.cwd) return;
    sink.session({
      id: str(state.id) || path.basename(ctx.file, '.jsonl'),
      atMs,
      status: CODEX_APPROVAL.has(type) ? 'waiting' : CODEX_ENDED.has(type) ? 'idle' : 'running',
      workspacePath: str(state.cwd),
      title: str(state.title) || null
    });
  }
};

/**
 * Codex repeats token_count events, so per-event `last_token_usage` over-counts. The running total is
 * authoritative; `last` is only used for a file's first event (a resumed session starts at a high total).
 * `output_tokens` already contains the reasoning tokens.
 */
function codexDelta(info: Json | undefined, state: Json): Pick<UsageRecord, 'input' | 'cacheRead' | 'output'> | null {
  if (!info) return null;
  const last = obj(info.last_token_usage);
  const total = obj(info.total_token_usage);
  const read = (u: Json) => ({ input: num(u.input_tokens), cached: num(u.cached_input_tokens), output: num(u.output_tokens) });
  let d: ReturnType<typeof read> | null = last ? read(last) : null;
  if (total) {
    const now = read(total);
    const prev = obj(state.total) as ReturnType<typeof read> | undefined;
    state.total = now;
    if (prev && now.input >= prev.input && now.output >= prev.output) {
      d = { input: now.input - prev.input, cached: Math.max(0, now.cached - prev.cached), output: now.output - prev.output };
    } else if (!d) {
      d = now;
    }
  }
  if (!d || d.input + d.output <= 0) return null;
  return { input: Math.max(0, d.input - d.cached), cacheRead: d.cached, output: d.output };
}

const antigravity: LogSource = {
  agent: 'antigravity',
  root: home => path.join(home, '.gemini', 'antigravity', 'brain'),
  accepts: file => path.basename(file) === 'transcript.jsonl',
  parse(line, ctx, sink) {
    if (line.length > 200_000) return;
    const row = JSON.parse(line) as Json;
    const atMs = readTime(row.created_at ?? row.timestamp, ctx.mtimeMs);
    const workspace = str(row.workspace);
    if (workspace) {
      ctx.state.cwd = workspace;
      sink.workspace(workspace, atMs);
    }
    // Counters sit at the top level, or nested in `usage` / `message.usage` in other versions.
    const u = obj(row.usage) ?? obj(obj(row.message)?.usage) ?? row;
    const rawInput = num(u.input_tokens ?? u.inputTokens ?? u.promptTokenCount);
    const cached = num(u.cache_read_tokens ?? u.cachedInputTokens ?? u.cachedContentTokenCount ?? u.cache_read_input_tokens);
    const output =
      num(u.output_tokens ?? u.outputTokens ?? u.candidatesTokenCount) + num(u.thinking_tokens ?? u.thinkingTokens);
    // Only the `cache_read_tokens` flavour reports cached tokens separately from the input.
    const input = u.cache_read_tokens === undefined ? Math.max(0, rawInput - cached) : rawInput;
    sink.usage({
      key: ctx.key,
      atMs,
      model: str(row.model) || 'gemini',
      project: str(ctx.state.cwd),
      input,
      cacheRead: cached,
      cacheWrite: 0,
      output
    });
  }
};

export const LOG_SOURCES: LogSource[] = [claude, codex, antigravity];
