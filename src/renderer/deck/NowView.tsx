import { useState } from 'react';
import { ArrowRight, Check, CircleAlert, ExternalLink, Hand, MessageSquare, Plug, TrendingDown, X } from 'lucide-react';
import { AGENTS, AGENT_IDS, isWorkerId } from '../../shared/agents';
import type { AttentionItem, LiveSession, ViewState } from '../../shared/domain';
import { baseName, formatAgo, formatClock, formatTokens, formatUsd } from '../../shared/format';
import { call } from '../lib/api';
import { AgentIcon } from '../ui/AgentIcon';
import { Button, Empty, IconButton, Segmented, attempt, toast } from '../ui/kit';
import { Horizon, RANGES } from './Horizon';
import { useNav } from './nav';

export function NowView({ state, now }: { state: ViewState; now: number }) {
  const [span, setSpan] = useState(RANGES[1].value);
  const agents = AGENT_IDS.map(id => state.agents[id]).filter(a => a.enabled);
  return (
    <div className="page">
      <Headline state={state} now={now} />
      <SetupHint state={state} />

      <section>
        <header className="section-head">
          <h2>照现在的速度跑下去</h2>
          <Segmented label="时间范围" value={span} options={RANGES} onChange={v => setSpan(v)} />
        </header>
        <Horizon agents={agents} now={now} span={span} />
      </section>

      <div className="columns">
        <section>
          <header className="section-head">
            <h2>提醒</h2>
            {state.attention.length > 1 && (
              <Button tone="ghost" small onClick={() => attempt(() => call('attention.dismissAll'))}>
                全部清除
              </Button>
            )}
          </header>
          {state.attention.length === 0 ? (
            <Empty title="没有事情在等你" />
          ) : (
            <ul className="rows">
              {state.attention.slice(0, 8).map(a => (
                <AttentionRow key={a.id} item={a} now={now} />
              ))}
            </ul>
          )}
        </section>
        <section>
          <header className="section-head">
            <h2>会话</h2>
            <span className="muted">
              今天 {formatTokens(agents.reduce((n, a) => n + a.today.total, 0))} Token ·{' '}
              {formatUsd(agents.reduce((n, a) => n + a.today.costUsd, 0))}
            </span>
          </header>
          {state.sessions.length === 0 ? (
            <Empty title="最近 24 小时没有会话">在 Claude Code、Codex 或 Antigravity 里开始工作后，会出现在这里。</Empty>
          ) : (
            <ul className="rows">
              {state.sessions.slice(0, 8).map(s => (
                <SessionRow key={`${s.agent}:${s.id}`} session={s} now={now} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

/** Waiting-for-approval alerts and agent-to-agent calls only work once the agents know about this app. */
function SetupHint({ state }: { state: ViewState }) {
  const nav = useNav();
  const targets = state.mount.targets.filter(t => state.settings.enabledAgents[t.agent]);
  const broken = targets.filter(t => t.state === 'outdated' || t.state === 'blocked');
  if (broken.length === 0 && targets.some(t => t.state === 'mounted')) return null;
  return (
    <p className="notice" data-calm={broken.length === 0 || undefined}>
      <Plug size={15} />
      {broken.length > 0
        ? `${broken.map(t => AGENTS[t.agent].name).join('、')} 的接入需要修复，否则收不到它的提醒。`
        : '还没有接入 Agent。接入后，它们等你批准时会在这里和悬浮条上提醒你，也能互相留言、查额度。'}
      <Button small onClick={() => nav.go('wiring')}>
        去接线
      </Button>
    </p>
  );
}

function Headline({ state, now }: { state: ViewState; now: number }) {
  const nav = useNav();
  const { best, ranked } = state.recommendation;
  const pick = ranked.find(r => r.agent === best);
  if (!pick) {
    const back = ranked
      .map(r => ({ agent: r.agent, at: state.agents[r.agent].forecast.blockedUntilMs ?? Infinity }))
      .sort((a, b) => a.at - b.at)[0];
    return (
      <div className="headline">
        <h1>{back ? '都用尽了，先歇一会儿' : '还没有启用能干活的 Agent'}</h1>
        <p>
          {back && Number.isFinite(back.at)
            ? `最早恢复的是 ${AGENTS[back.agent].name}，${formatClock(back.at, now)}。`
            : back
              ? '还不知道什么时候恢复。'
              : '到设置里打开 Claude、Codex 或 Antigravity。'}
        </p>
      </div>
    );
  }
  const rest = ranked.filter(r => r !== pick);
  return (
    <div className="headline">
      <div>
        <h1>
          下一个活，交给 <AgentIcon agent={pick.agent} size={30} /> {AGENTS[pick.agent].name}
        </h1>
        <p>{pick.reason}。</p>
        {rest.length > 0 && (
          <p className="muted">
            {rest.map(r => (
              <span key={r.agent}>
                {AGENTS[r.agent].name}：{r.reason}
              </span>
            ))}
          </p>
        )}
      </div>
      <Button tone="primary" className="btn-big" onClick={() => nav.compose({ target: pick.agent })}>
        派个任务 <ArrowRight size={16} />
      </Button>
    </div>
  );
}

const KIND_ICON = {
  approval: Hand,
  breaker: Hand,
  task_failed: CircleAlert,
  quota_low: TrendingDown,
  quota_forecast: TrendingDown,
  mention: MessageSquare,
  task_done: Check,
  turn_done: Check
};

function AttentionRow({ item, now }: { item: AttentionItem; now: number }) {
  const nav = useNav();
  const Icon = KIND_ICON[item.kind];
  const open = async () => {
    if (item.threadId) return nav.openThread(item.threadId);
    await focusSession(item);
  };
  const canOpen = Boolean(item.threadId) || item.kind === 'approval' || item.kind === 'turn_done';
  return (
    <li className="row" data-severity={item.severity}>
      <Icon size={16} className="row-icon" />
      <div className="row-main">
        <strong>{item.title}</strong>
        <span>{item.message}</span>
      </div>
      <time>{formatAgo(item.createdAtMs, now)}</time>
      <div className="row-actions">
        {canOpen && (
          <Button small onClick={() => void open()}>
            {item.kind === 'approval' ? '去处理' : '查看'}
          </Button>
        )}
        <IconButton label="忽略" onClick={() => attempt(() => call('attention.dismiss', { id: item.id }))}>
          <X size={14} />
        </IconButton>
      </div>
    </li>
  );
}

async function focusSession(s: Pick<LiveSession, 'agent' | 'workspacePath' | 'hwnd'>): Promise<void> {
  const ok = await call('session.focus', { agent: s.agent, workspacePath: s.workspacePath, hwnd: s.hwnd }).catch(() => false);
  if (!ok) toast(`没找到 ${AGENTS[s.agent].name} 的窗口，请手动切过去`, true);
}

const STATUS_TEXT = { waiting: '等你批准', running: '在干活', idle: '' };

function SessionRow({ session: s, now }: { session: LiveSession; now: number }) {
  const { agent } = s;
  return (
    <li className="row">
      <AgentIcon agent={agent} size={16} />
      <div className="row-main">
        <strong>{s.title}</strong>
        <span>{[s.workspacePath && baseName(s.workspacePath), s.detail].filter(Boolean).join(' · ') || AGENTS[agent].name}</span>
      </div>
      <time data-status={s.status}>{STATUS_TEXT[s.status] || formatAgo(s.updatedAtMs, now)}</time>
      <div className="row-actions">
        {s.hwnd ? (
          <IconButton label="切到这个窗口" onClick={() => void focusSession(s)}>
            <ExternalLink size={14} />
          </IconButton>
        ) : (
          isWorkerId(agent) && (
            <IconButton label={`在这个目录打开 ${AGENTS[agent].name}`} onClick={() => attempt(() => call('agent.launch', { agent, workspacePath: s.workspacePath }))}>
              <ExternalLink size={14} />
            </IconButton>
          )
        )}
      </div>
    </li>
  );
}
