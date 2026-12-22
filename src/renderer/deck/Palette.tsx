import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Activity, ExternalLink, FileText, ListChecks, Moon, Pin, Plug, Power, Receipt, RefreshCw, Settings, Square, Sun } from 'lucide-react';
import { AGENTS, WORKER_IDS } from '../../shared/agents';
import type { ViewState } from '../../shared/domain';
import { call } from '../lib/api';
import { AgentIcon } from '../ui/AgentIcon';
import { attempt } from '../ui/kit';
import type { Nav } from './nav';

interface Command {
  id: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  /** Extra words that should find it. */
  also?: string;
  run(): void;
}

function commands(state: ViewState, nav: Nav): Command[] {
  const act = (fn: () => Promise<unknown>, done?: string) => () => void attempt(fn, done);
  const workspace = state.workspaces.find(w => w.id === state.settings.activeWorkspace);
  const active = WORKER_IDS.filter(id => state.agents[id].enabled);
  const dark = state.settings.theme === 'dark';
  return [
    ...active.map(id => ({ id: `task-${id}`, label: `派任务给 ${AGENTS[id].name}`, icon: <AgentIcon agent={id} size={15} />, also: 'task new 新', run: () => nav.compose({ target: id }) })),
    { id: 'consult', label: '让所有 Agent 一起会诊', icon: <ListChecks size={15} />, also: 'all consult', run: () => nav.compose({ target: 'all' }) },
    { id: 'diff', label: '审查未提交的改动', icon: <FileText size={15} />, also: 'review diff git', run: () => nav.compose({ target: 'auto', attachDiff: true, mode: 'advise', content: '请审查这些改动：正确性、边界条件、并发和性能。只指出最关键的问题，并给出最小的修改建议。' }) },
    ...(state.activeRuns.length ? [{ id: 'stop', label: `停止全部任务（${state.activeRuns.length}）`, icon: <Square size={15} />, also: 'abort stop', run: act(() => call('run.abortAll'), '已停止') }] : []),
    ...active.map(id => ({ id: `open-${id}`, label: `打开 ${AGENTS[id].name}`, hint: workspace?.path ? workspace.name : undefined, icon: <ExternalLink size={15} />, also: 'launch open', run: act(() => call('agent.launch', { agent: id, workspacePath: workspace?.path ?? null })) })),
    { id: 'refresh', label: '刷新额度', icon: <RefreshCw size={15} />, also: 'refresh quota', run: act(() => call('quota.refresh'), '已刷新') },
    { id: 'theme', label: dark ? '换成浅色' : '换成深色', icon: dark ? <Sun size={15} /> : <Moon size={15} />, also: 'theme dark light 主题', run: act(() => call('settings.update', { theme: dark ? 'light' : 'dark' })) },
    { id: 'pin', label: state.settings.pinned ? '取消置顶' : '置顶主面板', icon: <Pin size={15} />, also: 'pin', run: act(() => call('settings.update', { pinned: !state.settings.pinned })) },
    { id: 'go-now', label: '此刻', icon: <Activity size={15} />, also: 'now home', run: () => nav.go('now') },
    { id: 'go-ledger', label: '账本', icon: <Receipt size={15} />, also: 'ledger cost usage 费用 用量', run: () => nav.go('ledger') },
    { id: 'go-wiring', label: '接线：MCP、接入、网络', icon: <Plug size={15} />, also: 'mcp mount network', run: () => nav.go('wiring') },
    { id: 'go-settings', label: '设置', icon: <Settings size={15} />, also: 'settings', run: () => nav.go('settings') },
    ...state.threads.slice(0, 30).map(t => ({ id: `t-${t.id}`, label: t.title, hint: '任务', icon: <ListChecks size={15} />, run: () => nav.openThread(t.id) })),
    { id: 'quit', label: '退出 Agent Flyout', icon: <Power size={15} />, also: 'quit exit', run: () => void call('app.quit') }
  ];
}

export function Palette({ state, nav, onClose }: { state: ViewState; nav: Nav; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  useEffect(() => ref.current?.showModal(), []);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = commands(state, nav)
    .filter(c => words.every(w => `${c.label} ${c.also ?? ''} ${c.hint ?? ''}`.toLowerCase().includes(w)))
    .slice(0, 9);
  const index = Math.min(at, found.length - 1);
  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };
  return (
    <dialog
      ref={ref}
      className="palette"
      aria-label="命令面板"
      onCancel={e => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={e => e.target === ref.current && onClose()}
    >
      <input
        autoFocus
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={found[index]?.id}
        value={query}
        placeholder="想做什么？"
        onChange={e => {
          setQuery(e.target.value);
          setAt(0);
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown') setAt((index + 1) % found.length);
          else if (e.key === 'ArrowUp') setAt((index - 1 + found.length) % found.length);
          else if (e.key === 'Enter') run(found[index]);
          else return;
          e.preventDefault();
        }}
      />
      <ul id="palette-list" role="listbox">
        {found.map((c, i) => (
          <li key={c.id} id={c.id} role="option" aria-selected={i === index} onPointerMove={() => setAt(i)} onClick={() => run(c)}>
            {c.icon}
            <span>{c.label}</span>
            {c.hint && <small>{c.hint}</small>}
          </li>
        ))}
        {found.length === 0 && <li className="none">没有匹配的命令</li>}
      </ul>
    </dialog>
  );
}
