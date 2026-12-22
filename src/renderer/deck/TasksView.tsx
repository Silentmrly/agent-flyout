import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Copy, LoaderCircle, Lock, PenLine, Play, Plus, RotateCw, SendHorizontal, ShieldCheck, Square, Trash2 } from 'lucide-react';
import { AGENTS, WORKER_IDS, isWorkerId, type WorkerId } from '../../shared/agents';
import type { BoardMessage, NewTask, TaskRun, ThreadDetail, ThreadSummary, ViewState } from '../../shared/domain';
import { formatAgo, formatDuration } from '../../shared/format';
import { call, useLoad } from '../lib/api';
import { AgentIcon } from '../ui/AgentIcon';
import { Button, IconButton, Segmented, attempt } from '../ui/kit';
import { Markdown } from '../ui/Markdown';
import { Composer } from './Composer';
import { useNav } from './nav';

export function TasksView({ state, now }: { state: ViewState; now: number }) {
  const nav = useNav();
  const [only, setOnly] = useState('');
  const threads = only ? state.threads.filter(t => t.workspaceId === only) : state.threads;
  const used = state.workspaces.filter(w => state.threads.some(t => t.workspaceId === w.id));
  const { threadId } = nav.place;
  return (
    <div className="tasks">
      <aside>
        <Button tone={threadId ? 'plain' : 'primary'} onClick={() => nav.compose()}>
          <Plus size={15} /> 新任务
        </Button>
        {used.length > 1 && (
          <select value={only} onChange={e => setOnly(e.target.value)} aria-label="按目录筛选">
            <option value="">所有目录</option>
            {used.map(w => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        )}
        <ul className="thread-list">
          {threads.map(t => (
            <ThreadItem key={t.id} thread={t} state={state} now={now} active={t.id === threadId} onOpen={() => nav.openThread(t.id)} />
          ))}
        </ul>
        {state.locks.map(l => (
          <div key={l.workspacePath} className="lock" title={l.workspacePath}>
            <Lock size={13} />
            <span>{AGENTS[l.holder as WorkerId]?.name ?? l.holder} 正在写入</span>
            <Button tone="ghost" small onClick={() => attempt(() => call('lock.release', { workspacePath: l.workspacePath }))}>
              解锁
            </Button>
          </div>
        ))}
      </aside>
      <main>{threadId ? <Thread key={threadId} id={threadId} state={state} now={now} /> : <Composer state={state} draft={nav.place.draft} />}</main>
    </div>
  );
}

const STATUS = { running: '进行中', held: '等你放行', failed: '没完成', open: '' };

function ThreadItem(props: { thread: ThreadSummary; state: ViewState; now: number; active: boolean; onOpen(): void }) {
  const { thread: t, state, now } = props;
  const place = state.workspaces.find(w => w.id === t.workspaceId);
  return (
    <li>
      <button type="button" aria-current={props.active} onClick={props.onOpen}>
        <strong>{t.title}</strong>
        <span className="thread-meta">
          {t.participants.filter(isWorkerId).map(p => (
            <AgentIcon key={p} agent={p} size={12} />
          ))}
          <span>{place?.path ? place.name : '全局'}</span>
          <span data-status={t.status}>{STATUS[t.status] || formatAgo(t.updatedAtMs, now)}</span>
        </span>
      </button>
    </li>
  );
}

function Thread({ id, state, now }: { id: string; state: ViewState; now: number }) {
  const nav = useNav();
  const summary = state.threads.find(t => t.id === id);
  const live = state.activeRuns.filter(r => r.threadId === id);
  const { value, reload } = useLoad(
    () => call('thread.get', { threadId: id }),
    [id, summary?.updatedAtMs, summary?.status, live.map(r => r.id + r.status).join()]
  );
  const end = useRef<HTMLDivElement>(null);
  const count = value?.messages.length ?? 0;
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [count, live.length]);
  const unread = state.workspaces.find(w => w.id === summary?.workspaceId)?.unread ?? 0;
  useEffect(() => {
    if (summary && unread > 0) void call('workspace.read', { workspaceId: summary.workspaceId });
  }, [summary, unread]);

  if (!value) return null;
  const { messages, runs } = value;
  const place = state.workspaces.find(w => w.id === value.summary.workspaceId);
  return (
    <div className="thread">
      <header className="thread-head">
        <div>
          <h1>{value.summary.title}</h1>
          <p className="muted">{place?.path ?? '没有指定目录'}</p>
        </div>
        <IconButton
          label="删除这个任务"
          onClick={() =>
            void attempt(async () => {
              await call('thread.delete', { threadId: id });
              nav.compose();
            }, '已删除')
          }
        >
          <Trash2 size={15} />
        </IconButton>
      </header>
      <div className="messages">
        {messages.map(m => (
          <Message key={m.id} message={m} run={runs.find(r => r.replyId === m.id)} now={now} />
        ))}
        {settled(value).map(r => (
          <FailedRun key={r.id} run={r} onRetry={() => void attempt(async () => (await call('run.retry', { runId: r.id }), reload()))} />
        ))}
        {live.map(r => (
          <LiveRun key={r.id} run={r} now={now} />
        ))}
        {value.summary.status === 'held' && (
          <div className="held">
            <p>Agent 之间已经自动来回了几轮。放行会让它们再继续，直接回复则由你接管。</p>
            <Button tone="primary" onClick={() => void attempt(() => call('thread.resume', { threadId: id }))}>
              <Play size={14} /> 放行
            </Button>
          </div>
        )}
        <div ref={end} />
      </div>
      <Reply thread={value} state={state} />
    </div>
  );
}

/** Failures worth showing: the last attempt of each agent on each request, if it did not work out. */
function settled({ runs }: ThreadDetail): TaskRun[] {
  const last = new Map(runs.map(r => [`${r.messageId}:${r.agent}`, r]));
  const newest = runs[runs.length - 1]?.messageId;
  return [...last.values()].filter(r => r.messageId === newest && (r.status === 'failed' || r.status === 'aborted') && !r.error?.startsWith('已放行'));
}

function Message({ message: m, run, now }: { message: BoardMessage; run?: TaskRun; now: number }) {
  if (m.sender === 'system') {
    return (
      <div className="msg-system">
        <Markdown text={m.content} />
      </div>
    );
  }
  const who = isWorkerId(m.sender) ? AGENTS[m.sender].name : '你';
  const to = m.target === 'all' ? '所有 Agent' : m.target ? AGENTS[m.target].name : null;
  return (
    <article className="msg" data-sender={m.sender === 'user' ? 'user' : 'agent'}>
      <header>
        {isWorkerId(m.sender) && <AgentIcon agent={m.sender} size={16} />}
        <strong>{who}</strong>
        {to && (
          <span className="muted">
            <ChevronRight size={12} /> {to}
          </span>
        )}
        {m.allowWrite && (
          <span className="tag">
            <PenLine size={11} /> 可写
          </span>
        )}
        {m.redactedCount > 0 && (
          <span className="tag" title="这些内容没有保存，也没有发给任何 Agent">
            <ShieldCheck size={11} /> 去掉 {m.redactedCount} 处密钥
          </span>
        )}
        <time>
          {run?.endedAtMs ? `用时 ${formatDuration(run.endedAtMs - run.startedAtMs)} · ` : ''}
          {formatAgo(m.createdAtMs, now)}
        </time>
        <IconButton label="复制" onClick={() => void attempt(() => call('app.copy', { text: m.content }), '已复制')}>
          <Copy size={13} />
        </IconButton>
      </header>
      <Markdown text={m.content} />
    </article>
  );
}

function LiveRun({ run, now }: { run: TaskRun; now: number }) {
  const tail = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (tail.current) tail.current.scrollTop = tail.current.scrollHeight;
  }, [run.tail]);
  return (
    <div className="run">
      <header>
        <AgentIcon agent={run.agent} size={16} />
        <strong>{AGENTS[run.agent].name}</strong>
        <span className="muted">
          {run.status === 'queued' ? '排队中' : `${run.mode === 'write' ? '正在改' : '正在看'} · ${formatDuration(Math.max(0, now - run.startedAtMs))}`}
        </span>
        <LoaderCircle size={14} className="spin" />
        <Button tone="ghost" small onClick={() => void attempt(() => call('run.abort', { runId: run.id }))}>
          <Square size={11} fill="currentColor" /> 停止
        </Button>
      </header>
      {run.tail && <pre ref={tail}>{run.tail}</pre>}
    </div>
  );
}

function FailedRun({ run, onRetry }: { run: TaskRun; onRetry(): void }) {
  return (
    <div className="run run-failed">
      <header>
        <AgentIcon agent={run.agent} size={16} />
        <strong>
          {AGENTS[run.agent].name} {run.status === 'aborted' ? '已停止' : '没能完成'}
        </strong>
        <Button small onClick={onRetry}>
          <RotateCw size={12} /> 重试
        </Button>
      </header>
      {run.error && <pre>{run.error}</pre>}
    </div>
  );
}

function Reply({ thread, state }: { thread: ThreadDetail; state: ViewState }) {
  const last = [...thread.messages].reverse().find(m => m.sender === 'user')?.target ?? null;
  const [target, setTarget] = useState<NewTask['target']>(last ?? thread.summary.participants.filter(isWorkerId).pop() ?? 'auto');
  const [content, setContent] = useState('');
  const [write, setWrite] = useState(false);
  const canWrite = target !== 'all' && state.workspaces.some(w => w.id === thread.summary.workspaceId && w.path !== null);
  const mode = write && canWrite ? 'write' : 'advise';
  const send = () => {
    if (!content.trim()) return;
    void attempt(async () => {
      await call('task.submit', { workspaceId: thread.summary.workspaceId, threadId: thread.summary.id, target, mode, content, attachDiff: false });
      setContent('');
    });
  };
  return (
    <footer className="reply">
      <textarea
        rows={2}
        value={content}
        placeholder="继续追问，之前的讨论会一起带过去"
        aria-label="回复"
        onChange={e => setContent(e.target.value)}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          send();
        }}
      />
      <div>
        <Segmented
          label="问谁"
          value={target}
          onChange={v => setTarget(v)}
          options={[
            ...WORKER_IDS.filter(id => state.agents[id].enabled).map(id => ({ value: id as NewTask['target'], label: <AgentIcon agent={id} size={15} />, title: AGENTS[id].name })),
            { value: 'all', label: '全部' }
          ]}
        />
        <button type="button" className="toggle" aria-pressed={mode === 'write'} disabled={!canWrite} title="允许这一次修改文件" onClick={() => setWrite(w => !w)}>
          <PenLine size={13} /> 可写
        </button>
        <IconButton label="发送" className="send" disabled={!content.trim()} onClick={send}>
          <SendHorizontal size={15} />
        </IconButton>
      </div>
    </footer>
  );
}

