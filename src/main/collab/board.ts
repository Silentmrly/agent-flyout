import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { WorkerId } from '../../shared/agents';
import type {
  BoardMessage,
  MessageKind,
  Participant,
  RunStatus,
  TaskRun,
  ThreadDetail,
  ThreadStatus,
  ThreadSummary,
  Workspace
} from '../../shared/domain';
import { baseName } from '../../shared/format';
import { ChangeEmitter } from '../emitter';
import { redactSecrets } from '../security/redactor';
import type { Database } from '../storage/database';

export const GLOBAL_WORKSPACE = '#global';

interface MessageRow {
  id: string;
  channel_id: string;
  sender: string;
  target_agent: string | null;
  kind: string;
  content: string;
  redacted_count: number;
  request_reply: number;
  allow_write: number;
  auto_turn_count: number;
  created_at_ms: number;
  chain_id: string;
}

interface RunRow {
  id: string;
  thread_id: string;
  workspace_id: string;
  message_id: string;
  reply_id: string | null;
  agent: string;
  mode: string;
  status: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  error: string | null;
  auto: number;
}

/** v0.1 called these differently; its rows are still in the table. */
const LEGACY_KINDS: Record<string, MessageKind> = { handoff_diff: 'diff', handoff_consult: 'context' };

const toMessage = (r: MessageRow): BoardMessage => ({
  id: r.id,
  threadId: r.chain_id,
  workspaceId: r.channel_id,
  sender: r.sender as Participant,
  target: r.target_agent as BoardMessage['target'],
  kind: LEGACY_KINDS[r.kind] ?? (r.kind as MessageKind),
  content: r.content,
  redactedCount: r.redacted_count,
  wantsReply: r.request_reply === 1,
  allowWrite: r.allow_write === 1,
  autoTurn: r.auto_turn_count,
  createdAtMs: r.created_at_ms
});

const toRun = (r: RunRow): TaskRun => ({
  id: r.id,
  threadId: r.thread_id,
  workspaceId: r.workspace_id,
  messageId: r.message_id,
  replyId: r.reply_id,
  agent: r.agent as WorkerId,
  mode: r.mode as TaskRun['mode'],
  status: r.status as RunStatus,
  startedAtMs: r.started_at_ms,
  endedAtMs: r.ended_at_ms,
  error: r.error,
  auto: r.auto === 1
});

function threadTitle(content: string): string {
  const line = content
    .split('\n')
    .map(l => l.replace(/^[#>*\s`-]+/, '').replace(/[*`]+/g, '').trim())
    .find(Boolean);
  if (!line) return '（空）';
  return line.length > 48 ? `${line.slice(0, 48)}…` : line;
}

export interface PostInput {
  workspaceId: string;
  threadId?: string;
  sender: Participant;
  target?: BoardMessage['target'];
  kind?: MessageKind;
  content: string;
  wantsReply?: boolean;
  allowWrite?: boolean;
  autoTurn?: number;
}

/** Threads, messages and runs. Everything written here has had its secrets removed first. */
export class BoardStore extends ChangeEmitter {
  constructor(private readonly db: Database) {
    super();
    this.ensure(GLOBAL_WORKSPACE, '全局', null, 0);
  }

  /* ---------------------------------------------------------- workspaces */

  private ensure(id: string, name: string, dir: string | null, atMs: number): boolean {
    return (
      this.db.sql
        .prepare('INSERT OR IGNORE INTO collab_channels (id, name, workspace_path, last_message_at_ms) VALUES (?, ?, ?, ?)')
        .run(id, name, dir, atMs).changes > 0
    );
  }

  /** Accepts a workspace id, a folder path or a name for the global space. */
  resolve(raw?: string | null): Workspace {
    const wanted = raw?.trim();
    if (!wanted || /^#?(global|全局)$/i.test(wanted)) return this.get(GLOBAL_WORKSPACE)!;
    const known = this.get(wanted);
    if (known) return known;
    const full = path.resolve(wanted);
    const id = full.toLowerCase();
    this.ensure(id, baseName(full), full, Date.now());
    return this.get(id)!;
  }

  get(id: string): Workspace | null {
    return this.workspaces().find(w => w.id === id) ?? null;
  }

  workspaces(): Workspace[] {
    const rows = this.db.sql.prepare('SELECT * FROM collab_channels ORDER BY last_message_at_ms DESC').all() as unknown as Array<{
      id: string;
      name: string;
      workspace_path: string | null;
      unread_count: number;
      last_message_at_ms: number;
    }>;
    return rows.map(r => ({
      id: r.id,
      name: r.name.replace(/^#/, ''),
      path: r.workspace_path,
      unread: r.unread_count,
      lastActivityMs: r.last_message_at_ms
    }));
  }

  /** Folders seen in the agents' logs become places a task can be sent to. */
  addWorkspaces(found: Array<{ path: string; atMs: number }>): void {
    let added = false;
    for (const f of found) added = this.ensure(path.resolve(f.path).toLowerCase(), baseName(f.path), f.path, f.atMs) || added;
    if (added) this.changed();
  }

  markRead(workspaceId: string): void {
    const { changes } = this.db.sql
      .prepare('UPDATE collab_channels SET unread_count = 0 WHERE id = ? AND unread_count > 0')
      .run(workspaceId);
    if (changes > 0) this.changed();
  }

  /* ------------------------------------------------------------ messages */

  post(input: PostInput): BoardMessage {
    const { sanitizedText, redactedCount } = redactSecrets(input.content);
    const msg: BoardMessage = {
      id: randomUUID(),
      threadId: input.threadId ?? randomUUID(),
      workspaceId: input.workspaceId,
      sender: input.sender,
      target: input.target ?? null,
      kind: input.kind ?? 'chat',
      content: sanitizedText,
      redactedCount,
      wantsReply: Boolean(input.wantsReply),
      allowWrite: Boolean(input.allowWrite),
      autoTurn: input.autoTurn ?? 0,
      // Strictly increasing, so a reply never sorts before its question.
      createdAtMs: Math.max(Date.now(), this.lastMessageMs(input.threadId) + 1)
    };
    this.db.tx(() => {
      this.db.sql
        .prepare(
          `INSERT INTO collab_messages (id, channel_id, sender, target_agent, kind, content, redacted_count,
             request_reply, allow_write, auto_turn_count, status, created_at_ms, chain_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'delivered', ?, ?)`
        )
        .run(
          msg.id,
          msg.workspaceId,
          msg.sender,
          msg.target,
          msg.kind,
          msg.content,
          msg.redactedCount,
          Number(msg.wantsReply),
          Number(msg.allowWrite),
          msg.autoTurn,
          msg.createdAtMs,
          msg.threadId
        );
      this.db.sql
        .prepare('UPDATE collab_channels SET last_message_at_ms = ?, unread_count = unread_count + ? WHERE id = ?')
        .run(msg.createdAtMs, msg.sender === 'user' ? 0 : 1, msg.workspaceId);
    });
    this.changed();
    return msg;
  }

  private lastMessageMs(threadId?: string): number {
    if (!threadId) return 0;
    const row = this.db.sql.prepare('SELECT MAX(created_at_ms) AS t FROM collab_messages WHERE chain_id = ?').get(threadId);
    return (row as { t: number | null }).t ?? 0;
  }

  threadMessages(threadId: string): BoardMessage[] {
    return (
      this.db.sql
        .prepare('SELECT * FROM collab_messages WHERE chain_id = ? ORDER BY created_at_ms')
        .all(threadId) as unknown as MessageRow[]
    ).map(toMessage);
  }

  recentMessages(workspaceId: string, limit = 30): BoardMessage[] {
    const n = Math.min(200, Math.max(1, Math.floor(limit) || 30));
    return (
      this.db.sql
        .prepare('SELECT * FROM collab_messages WHERE channel_id = ? ORDER BY created_at_ms DESC LIMIT ?')
        .all(workspaceId, n) as unknown as MessageRow[]
    )
      .map(toMessage)
      .reverse();
  }

  message(id: string): BoardMessage | null {
    const row = this.db.sql.prepare('SELECT * FROM collab_messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  /* ---------------------------------------------------------------- runs */

  saveRun(run: TaskRun): void {
    this.db.sql
      .prepare(
        // An upsert rather than a replace: rowid is the tie-breaker for runs started in the same millisecond.
        `INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET reply_id = excluded.reply_id, mode = excluded.mode, status = excluded.status,
           started_at_ms = excluded.started_at_ms, ended_at_ms = excluded.ended_at_ms, error = excluded.error`
      )
      .run(
        run.id,
        run.threadId,
        run.workspaceId,
        run.messageId,
        run.replyId,
        run.agent,
        run.mode,
        run.status,
        run.startedAtMs,
        run.endedAtMs,
        run.error && redactSecrets(run.error).sanitizedText,
        Number(run.auto)
      );
    this.changed();
  }

  run(id: string): TaskRun | null {
    const row = this.db.sql.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  threadRuns(threadId: string): TaskRun[] {
    return (
      this.db.sql.prepare('SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at_ms, rowid').all(threadId) as unknown as RunRow[]
    ).map(toRun);
  }

  /** Whatever was running when the app went away is not running now. */
  closeOrphans(): number {
    return Number(
      this.db.sql
        .prepare("UPDATE runs SET status = 'aborted', ended_at_ms = ?, error = '应用退出时中断' WHERE status IN ('running', 'queued')")
        .run(Date.now()).changes
    );
  }

  /* ------------------------------------------------------------- threads */

  threads(limit = 60): ThreadSummary[] {
    const rows = this.db.sql
      .prepare(
        `SELECT chain_id AS id, channel_id, COUNT(*) AS n, MIN(created_at_ms) AS created, MAX(created_at_ms) AS updated,
                GROUP_CONCAT(DISTINCT sender) AS senders, GROUP_CONCAT(DISTINCT target_agent) AS targets
         FROM collab_messages GROUP BY chain_id ORDER BY updated DESC LIMIT ?`
      )
      .all(limit) as unknown as Array<{
      id: string;
      channel_id: string;
      n: number;
      created: number;
      updated: number;
      senders: string;
      targets: string | null;
    }>;
    const first = this.db.sql.prepare('SELECT content FROM collab_messages WHERE chain_id = ? ORDER BY created_at_ms LIMIT 1');
    const runs = this.db.sql.prepare('SELECT message_id, status FROM runs WHERE thread_id = ? ORDER BY started_at_ms DESC, rowid DESC');
    return rows.map(r => {
      const history = runs.all(r.id) as unknown as Array<{ message_id: string; status: RunStatus }>;
      const people = new Set([...r.senders.split(','), ...(r.targets ?? '').split(',')]);
      return {
        id: r.id,
        workspaceId: r.channel_id,
        title: threadTitle((first.get(r.id) as { content: string }).content),
        status: threadStatus(history),
        participants: (['user', 'claude', 'codex', 'antigravity'] as Participant[]).filter(p => people.has(p)),
        messageCount: r.n,
        createdAtMs: r.created,
        updatedAtMs: r.updated
      };
    });
  }

  thread(threadId: string): ThreadDetail | null {
    const messages = this.threadMessages(threadId);
    if (messages.length === 0) return null;
    const runs = this.threadRuns(threadId);
    const people = new Set<string | null>(messages.flatMap(m => [m.sender, m.target]));
    return {
      messages,
      runs,
      summary: {
        id: threadId,
        workspaceId: messages[0].workspaceId,
        title: threadTitle(messages[0].content),
        status: threadStatus([...runs].reverse().map(r => ({ message_id: r.messageId, status: r.status }))),
        participants: (['user', 'claude', 'codex', 'antigravity'] as Participant[]).filter(p => people.has(p)),
        messageCount: messages.length,
        createdAtMs: messages[0].createdAtMs,
        updatedAtMs: messages[messages.length - 1].createdAtMs
      }
    };
  }

  deleteThread(threadId: string): void {
    this.db.tx(() => {
      this.db.sql.prepare('DELETE FROM collab_messages WHERE chain_id = ?').run(threadId);
      this.db.sql.prepare('DELETE FROM runs WHERE thread_id = ?').run(threadId);
    });
    this.changed();
  }
}

/** `runs` newest first. Only the latest request counts: an old failure that was retried is history. */
function threadStatus(runs: Array<{ message_id: string; status: RunStatus }>): ThreadStatus {
  const latest = runs.filter(r => r.message_id === runs[0]?.message_id);
  if (runs.some(r => r.status === 'running' || r.status === 'queued')) return 'running';
  if (runs.some(r => r.status === 'held')) return 'held';
  if (latest.length > 0 && latest.every(r => r.status === 'failed' || r.status === 'aborted')) return 'failed';
  return 'open';
}
