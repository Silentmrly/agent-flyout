import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AGENTS, WORKER_IDS, isWorkerId, type WorkerId } from '../../shared/agents';
import type { BoardMessage, NewTask, RunMode, TaskRun } from '../../shared/domain';
import { MINUTE } from '../../shared/time';
import { ChangeEmitter } from '../emitter';
import type { BoardStore } from './board';
import type { WriteLocks } from './locks';
import type { RunResult, Runners } from './runners';

/** Agents may wake each other this many times in a row before a person has to agree to more. */
export const MAX_AUTO_TURNS = 2;
const AGENT_WAKES_PER_WINDOW = 6;
const WAKE_WINDOW_MS = 10 * MINUTE;
const TIMEOUT_MS: Record<RunMode, number> = { advise: 5 * MINUTE, write: 20 * MINUTE };
const MAX_PER_AGENT = 2;
const TAIL_CHARS = 1500;
const TRANSCRIPT_CHARS = 12_000;

export interface EngineHooks {
  /** Best agent for a new task, leaving out the ones already tried. */
  route(exclude: WorkerId[]): WorkerId | null;
  failover(): boolean;
  finished?(run: TaskRun, thread: { title: string; reply: string | null }): void;
  held?(message: BoardMessage): void;
}

interface Live {
  run: TaskRun;
  abort: AbortController;
  tail: string;
}

const now = () => Date.now();
/** Failures another agent can plausibly get around. */
const QUOTA_ERROR = /rate.?limit|usage limit|quota|429|limit reached|too many requests|额度|没有找到|没有在运行/i;

/** Turns messages into runs of real agents, and keeps agents from talking to each other forever. */
export class TaskEngine extends ChangeEmitter {
  private readonly live = new Map<string, Live>();
  private readonly waiting: Array<{ run: TaskRun; start: () => void }> = [];
  private agentWakes: number[] = [];
  private lastFinished = new Map<string, number>();

  constructor(
    private readonly board: BoardStore,
    private readonly locks: WriteLocks,
    private readonly runners: Runners,
    private readonly hooks: EngineHooks,
    private readonly fallbackCwd: string
  ) {
    super();
    board.closeOrphans();
  }

  /* -------------------------------------------------------------- intake */

  /** A person sends a task. Speaking also resets the automatic-turn counter of the thread. */
  submit(task: NewTask, extra?: { diff?: string }): { threadId: string } {
    const content = task.content.trim();
    if (!content && !extra?.diff) throw new Error('任务内容是空的');
    if (task.mode === 'write' && task.target === 'all') throw new Error('写入任务一次只能交给一个 Agent');
    const workspace = this.board.resolve(task.workspaceId);
    const auto = task.target === 'auto';
    const target = task.target === 'auto' ? this.hooks.route([]) : task.target;
    if (!target) throw new Error('现在没有可用的 Agent：额度都用尽了');

    // Answering in person settles what was waiting for permission.
    if (task.threadId) {
      for (const run of this.board.threadRuns(task.threadId)) {
        if (run.status === 'held') this.board.saveRun({ ...run, status: 'aborted', error: '你已直接回复' });
      }
    }
    const body = extra?.diff ? `${content || '请审查这些改动。'}\n\n\`\`\`diff\n${extra.diff}\n\`\`\`` : content;
    const msg = this.board.post({
      workspaceId: workspace.id,
      threadId: task.threadId,
      sender: 'user',
      target,
      kind: extra?.diff ? 'diff' : 'chat',
      content: body,
      wantsReply: true,
      allowWrite: task.mode === 'write',
      autoTurn: 0
    });
    this.dispatch(msg, auto);
    return { threadId: msg.threadId };
  }

  /**
   * An agent posts over MCP. Which thread it belongs to and how many automatic hops it took
   * are decided here, never taken from the caller.
   */
  postFromAgent(input: {
    sender: WorkerId;
    workspace: string | null;
    target: WorkerId | 'all' | null;
    content: string;
    wantsReply: boolean;
    threadId?: string;
    kind?: 'chat' | 'context';
  }): { message: BoardMessage; held: boolean } {
    const workspace = this.board.resolve(input.workspace);
    const own = [...this.live.values()].find(l => l.run.agent === input.sender && l.run.workspaceId === workspace.id);
    const known = input.threadId && this.board.threadMessages(input.threadId).length > 0 ? input.threadId : undefined;
    const threadId = known ?? own?.run.threadId;
    const hops = threadId ? this.autoTurns(threadId) : 0;

    const message = this.board.post({
      workspaceId: threadId ? (this.board.threadMessages(threadId)[0]?.workspaceId ?? workspace.id) : workspace.id,
      threadId,
      sender: input.sender,
      target: input.target,
      kind: input.kind ?? 'chat',
      content: input.content,
      wantsReply: input.wantsReply,
      autoTurn: hops + 1
    });
    if (!input.wantsReply || !input.target) return { message, held: false };

    this.agentWakes = this.agentWakes.filter(t => t > now() - WAKE_WINDOW_MS);
    if (message.autoTurn > MAX_AUTO_TURNS || this.agentWakes.length >= AGENT_WAKES_PER_WINDOW) {
      this.hold(message);
      return { message, held: true };
    }
    this.agentWakes.push(now());
    this.dispatch(message, false);
    return { message, held: false };
  }

  /** Automatic hops since a person last spoke in this thread. */
  private autoTurns(threadId: string): number {
    const messages = this.board.threadMessages(threadId);
    const lastHuman = messages.map(m => m.sender).lastIndexOf('user');
    return messages.slice(lastHuman + 1).filter(m => isWorkerId(m.sender) && m.wantsReply).length;
  }

  private targetsOf(msg: BoardMessage): WorkerId[] {
    const all = msg.target === 'all' ? WORKER_IDS : msg.target ? [msg.target] : [];
    return all.filter(t => t !== msg.sender);
  }

  private hold(msg: BoardMessage): void {
    for (const agent of this.targetsOf(msg)) {
      this.board.saveRun({ ...this.newRun(msg, agent, false), status: 'held', endedAtMs: now() });
    }
    this.board.post({
      workspaceId: msg.workspaceId,
      threadId: msg.threadId,
      sender: 'system',
      kind: 'system',
      content: `Agent 之间已经自动来回 ${MAX_AUTO_TURNS} 轮，先停在这里。看过内容后可以放行，或者直接回复。`
    });
    this.hooks.held?.(msg);
  }

  /** The person agreed: run what was held, and give the thread a fresh allowance. */
  resume(threadId: string): boolean {
    const held = this.board.threadRuns(threadId).filter(r => r.status === 'held');
    if (held.length === 0) return false;
    this.board.post({ workspaceId: held[0].workspaceId, threadId, sender: 'user', content: '继续。' });
    for (const run of held) {
      const msg = this.board.message(run.messageId);
      this.board.saveRun({ ...run, status: 'aborted', error: '已放行，见后续执行' });
      if (msg) this.launch(msg, run.agent, run.mode, false, []);
    }
    return true;
  }

  retry(runId: string): boolean {
    const run = this.board.run(runId);
    const msg = run && this.board.message(run.messageId);
    if (!run || !msg || this.live.has(runId)) return false;
    this.launch(msg, run.agent, msg.allowWrite ? 'write' : 'advise', run.auto, []);
    return true;
  }

  /* ------------------------------------------------------------- running */

  private dispatch(msg: BoardMessage, auto: boolean): void {
    for (const agent of this.targetsOf(msg)) this.launch(msg, agent, msg.allowWrite ? 'write' : 'advise', auto, []);
  }

  private newRun(msg: BoardMessage, agent: WorkerId, auto: boolean): TaskRun {
    return {
      id: randomUUID(),
      threadId: msg.threadId,
      workspaceId: msg.workspaceId,
      messageId: msg.id,
      replyId: null,
      agent,
      mode: msg.allowWrite ? 'write' : 'advise',
      status: 'running',
      startedAtMs: now(),
      endedAtMs: null,
      error: null,
      auto
    };
  }

  private launch(msg: BoardMessage, agent: WorkerId, mode: RunMode, auto: boolean, tried: WorkerId[]): void {
    const run: TaskRun = { ...this.newRun(msg, agent, auto), mode };
    const start = () => void this.execute(run, msg, [...tried, agent]);
    if (this.runningFor(agent) >= MAX_PER_AGENT) {
      run.status = 'queued';
      this.waiting.push({ run, start });
      this.board.saveRun(run);
    } else {
      start();
    }
  }

  private runningFor(agent: WorkerId): number {
    return [...this.live.values()].filter(l => l.run.agent === agent).length;
  }

  private drain(agent: WorkerId): void {
    const i = this.waiting.findIndex(w => w.run.agent === agent);
    if (i !== -1 && this.runningFor(agent) < MAX_PER_AGENT) this.waiting.splice(i, 1)[0].start();
  }

  private async execute(run: TaskRun, msg: BoardMessage, tried: WorkerId[]): Promise<void> {
    const dir = this.board.get(run.workspaceId)?.path;
    const cwd = dir && fs.existsSync(dir) ? dir : this.fallbackCwd;
    const holder: string = run.agent;
    let locked = false;
    if (run.mode === 'write') {
      const rival = [...this.live.values()].find(l => l.run.mode === 'write' && l.run.workspaceId === run.workspaceId);
      const lock = rival
        ? { ok: false, holder: rival.run.agent as string }
        : dir
          ? this.locks.acquire(cwd, holder, true)
          : { ok: false, holder: '' };
      locked = lock.ok;
      if (!lock.ok) {
        // Never write without the lock. Reading and advising is still useful.
        run.mode = 'advise';
        this.system(
          run,
          dir
            ? `目录正由 ${AGENTS[lock.holder as WorkerId]?.name ?? lock.holder} 写入，这次改为只读执行。`
            : '没有指定工作目录，这次改为只读执行。'
        );
      }
    }

    const live: Live = { run, abort: new AbortController(), tail: '' };
    this.live.set(run.id, live);
    Object.assign(run, { status: 'running', startedAtMs: now() });
    this.board.saveRun(run);
    this.changed();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      live.abort.abort();
    }, TIMEOUT_MS[run.mode]);

    let result: RunResult | null = null;
    try {
      result = await this.runners[run.agent]({
        prompt: this.prompt(run, msg, cwd),
        cwd,
        mode: run.mode,
        signal: live.abort.signal,
        onOutput: chunk => {
          live.tail = (live.tail + stripAnsi(chunk)).slice(-TAIL_CHARS);
          this.changed();
        }
      });
      if (live.abort.signal.aborted) throw new Error('已中止');
      run.status = result.handoff ? 'handoff' : 'done';
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      run.status = live.abort.signal.aborted && !timedOut ? 'aborted' : 'failed';
      run.error = timedOut ? `超过 ${TIMEOUT_MS[run.mode] / MINUTE} 分钟没有完成` : text;
    } finally {
      clearTimeout(timer);
      this.live.delete(run.id);
      this.lastFinished.set(`${run.agent}:${run.workspaceId}`, now());
      if (locked) this.locks.release(cwd, holder);
    }

    run.endedAtMs = now();
    if (result && run.status !== 'aborted' && run.status !== 'failed') {
      run.replyId = this.board.post({
        workspaceId: run.workspaceId,
        threadId: run.threadId,
        sender: result.handoff ? 'system' : run.agent,
        target: isWorkerId(msg.sender) ? msg.sender : null,
        kind: result.handoff ? 'system' : 'chat',
        content: result.reply,
        autoTurn: msg.autoTurn
      }).id;
    }
    this.board.saveRun(run);
    this.changed();
    this.drain(run.agent);

    if (run.status === 'failed' && run.auto && this.hooks.failover() && QUOTA_ERROR.test(run.error ?? '')) {
      const next = this.hooks.route(tried);
      if (next) {
        this.system(run, `${AGENTS[run.agent].name} 接不了（${firstLine(run.error!)}），转给 ${AGENTS[next].name}。`);
        this.launch(msg, next, run.mode, true, tried);
        return;
      }
    }
    this.hooks.finished?.(run, {
      title: this.board.thread(run.threadId)?.summary.title ?? '',
      reply: result?.reply ?? null
    });
  }

  private system(run: TaskRun, content: string): void {
    this.board.post({ workspaceId: run.workspaceId, threadId: run.threadId, sender: 'system', kind: 'system', content });
  }

  private prompt(run: TaskRun, msg: BoardMessage, cwd: string): string {
    const rule =
      run.mode === 'write'
        ? `你可以修改 ${cwd} 里的文件。完成后简要说明改了什么、怎么验证。`
        : `只读任务：不要修改任何文件。只做分析、审查或提出建议。工作目录是 ${cwd}。`;
    const from = msg.sender === 'user' ? '用户' : isWorkerId(msg.sender) ? AGENTS[msg.sender].name : '系统';
    const history = this.board
      .threadMessages(run.threadId)
      .filter(m => m.createdAtMs < msg.createdAtMs && m.sender !== 'system')
      .map(m => `【${m.sender === 'user' ? '用户' : AGENTS[m.sender as WorkerId].name}】\n${m.content}`)
      .join('\n\n');
    return [
      rule,
      history && `之前的讨论：\n${history.length > TRANSCRIPT_CHARS ? `…\n${history.slice(-TRANSCRIPT_CHARS)}` : history}`,
      `来自${from}：\n${msg.content}`
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /* ------------------------------------------------------------- control */

  abort(runId: string): boolean {
    const i = this.waiting.findIndex(w => w.run.id === runId);
    if (i !== -1) {
      const [{ run }] = this.waiting.splice(i, 1);
      this.board.saveRun({ ...run, status: 'aborted', endedAtMs: now(), error: '已中止' });
      return true;
    }
    const live = this.live.get(runId);
    live?.abort.abort();
    return Boolean(live);
  }

  abortAll(): number {
    const ids = [...this.waiting.map(w => w.run.id), ...this.live.keys()];
    ids.forEach(id => this.abort(id));
    return ids.length;
  }

  activeRuns(): TaskRun[] {
    return [...[...this.live.values()].map(l => ({ ...l.run, tail: l.tail })), ...this.waiting.map(w => w.run)].sort(
      (a, b) => a.startedAtMs - b.startedAtMs
    );
  }

  /** True while, or right after, one of our own runs worked in this folder: its log lines arrive a little late. */
  isOurs(agent: string, workspacePath: string | null): boolean {
    const id = workspacePath && this.board.resolve(workspacePath).id;
    return (
      [...this.live.values()].some(l => l.run.agent === agent && l.run.workspaceId === id) ||
      now() - (this.lastFinished.get(`${agent}:${id}`) ?? 0) < 20_000
    );
  }
}

const firstLine = (s: string): string => s.split('\n').find(l => l.trim())?.trim().slice(0, 80) ?? '';
// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n');
