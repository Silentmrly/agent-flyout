import { useLayoutEffect, useRef, type PointerEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { AGENTS, AGENT_IDS } from '../../shared/agents';
import type { AgentSnapshot, AttentionItem, ViewState } from '../../shared/domain';
import { describeForecast } from '../../shared/forecast';
import { formatCny, formatDurationShort } from '../../shared/format';
import { call, useNow, useViewState } from '../lib/api';
import { AgentIcon } from '../ui/AgentIcon';
import '../styles/base.css';
import '../styles/strip.css';

/** The one number worth a glance: time if time is short, otherwise how full the tank is. */
function headline(s: AgentSnapshot, now: number): { value: string; note: string; tone: '' | 'low' | 'dry' } {
  const { forecast: f } = s;
  if (!f.binding) return { value: '—', note: s.error ? '读不到' : '无数据', tone: '' };
  if (s.balance) return { value: formatCny(s.balance.cny, true), note: '余额', tone: f.binding.remaining < 15 ? 'low' : '' };
  if (f.verdict === 'empty') {
    const back = f.blockedUntilMs;
    return back && Number.isFinite(back) ? { value: formatDurationShort(back - now), note: '后恢复', tone: 'dry' } : { value: '0%', note: '用尽', tone: 'dry' };
  }
  if (f.verdict === 'runs_out') return { value: formatDurationShort(f.binding.emptyAtMs! - now), note: '后见底', tone: 'low' };
  return { value: `${Math.round(f.binding.remaining)}%`, note: s.source === 'estimate' ? '估算' : f.verdict === 'tight' ? '勉强够' : f.verdict === 'unknown' ? '剩余' : '够用', tone: '' };
}

function Tube({ s }: { s: AgentSnapshot }) {
  return (
    <span className="tube" data-state={s.activity}>
      {s.forecast.binding && <i style={{ '--level': `${s.forecast.binding?.remaining }%`, background: AGENTS[s.agent].color } as React.CSSProperties} />}
    </span>
  );
}

function Popup({ item, more }: { item: AttentionItem; more: number }) {
  const act = () => {
    void call('deck.open', item.threadId ? { view: 'tasks', threadId: item.threadId } : { view: 'now' });
    void call('attention.dismiss', { id: item.id });
  };
  const focus = async () => {
    const found = await call('session.focus', { agent: item.agent, workspacePath: item.workspacePath, hwnd: item.hwnd });
    if (found) void call('attention.dismiss', { id: item.id });
    else act();
  };
  return (
    <section className="popup" data-severity={item.severity} role={item.severity === 'act' ? 'alert' : 'status'}>
      <AgentIcon agent={item.agent} size={16} />
      <div className="popup-text">
        <strong>{item.title}</strong>
        <p>{item.message}</p>
      </div>
      <div className="popup-actions">
        <button type="button" className="btn btn-primary btn-small" onClick={() => void (item.threadId || item.kind.startsWith('quota') ? act() : focus())}>
          {item.kind === 'approval' ? '去处理' : item.kind === 'breaker' ? '去看看' : '查看'}
        </button>
        <button type="button" className="btn btn-ghost btn-small" onClick={() => void call('attention.dismiss', { id: item.id })}>
          忽略{more > 0 && `（还有 ${more} 条）`}
        </button>
      </div>
    </section>
  );
}

function Strip({ state }: { state: ViewState }) {
  const now = useNow();
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const agents = AGENT_IDS.map(id => state.agents[id]).filter(a => a.enabled);
  const { form, side, popupAbove } = state.strip;

  useLayoutEffect(() => {
    const report = () => {
      const all = root.current!.getBoundingClientRect();
      const b = bar.current!.getBoundingClientRect();
      void call('strip.size', { width: Math.ceil(all.width), height: Math.ceil(all.height), barHeight: Math.ceil(b.height) });
    };
    const ro = new ResizeObserver(report);
    ro.observe(root.current!);
    ro.observe(bar.current!);
    report();
    return () => ro.disconnect();
  }, []);

  const down = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.screenX, y: e.screenY, moved: false };
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    // A click with a slightly unsteady hand is still a click.
    if (!d.moved && Math.hypot(e.screenX - d.x, e.screenY - d.y) < 4) return;
    if (!d.moved) void call('strip.drag', { phase: 'start' });
    d.moved = true;
    void call('strip.drag', { phase: 'move' });
  };
  const up = () => {
    if (drag.current?.moved) void call('strip.drag', { phase: 'end' });
    else if (drag.current) void call('deck.toggle');
    drag.current = null;
  };

  const waiting = state.attention.filter(a => a.severity === 'act').length;
  return (
    <div
      ref={root}
      className="strip-root"
      data-side={side}
      data-above={popupAbove || undefined}
      onPointerEnter={() => void call('strip.hover', { over: true })}
      onPointerLeave={() => void call('strip.hover', { over: false })}
      onContextMenu={e => {
        e.preventDefault();
        void call('strip.menu');
      }}
    >
      <div ref={bar} className={`bar bar-${form}`} role="button" tabIndex={0} aria-label="打开 Agent Flyout" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={e => e.key === 'Enter' && void call('deck.toggle')}>
        {agents.map(s => {
          if (form === 'tab') return <Tube key={s.agent} s={s} />;
          const h = headline(s, now);
          return (
            <div key={s.agent} className="cell" data-tone={h.tone} title={`${AGENTS[s.agent].name}：${describeForecast(s.forecast, now)}${s.stale ? '（刷新失败，显示上次读数）' : ''}`}>
              <span className="cell-icon" data-state={s.activity}>
                <AgentIcon agent={s.agent} size={17} />
              </span>
              <span className="cell-text">
                <b>{h.value}</b>
                <small>{s.activity === 'waiting' ? '等你批准' : h.note}</small>
              </span>
              <Tube s={s} />
            </div>
          );
        })}
        {form === 'tab' && waiting > 0 && <span className="tab-badge">{waiting}</span>}
      </div>
      {state.popup && form === 'bar' && <Popup key={state.popup.id} item={state.popup} more={state.attention.length - 1} />}
    </div>
  );
}

function App() {
  const state = useViewState();
  return state && <Strip state={state} />;
}

createRoot(document.getElementById('root')!).render(<App />);
