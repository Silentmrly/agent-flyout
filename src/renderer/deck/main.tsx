import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, ListChecks, Pin, Plug, Receipt, RefreshCw, Search, Settings, X } from 'lucide-react';
import type { DeckView } from '../../shared/contract';
import type { ViewState } from '../../shared/domain';
import { formatAgo } from '../../shared/format';
import { call, on, useNow, useViewState } from '../lib/api';
import { IconButton, Toasts, attempt } from '../ui/kit';
import { LedgerView } from './LedgerView';
import { NavContext, type Nav, type Place } from './nav';
import { NowView } from './NowView';
import { Palette } from './Palette';
import { SettingsView } from './SettingsView';
import { TasksView } from './TasksView';
import { WiringView } from './WiringView';
import '../styles/base.css';
import '../styles/deck.css';

const VIEWS: Array<{ id: DeckView; label: string; icon: typeof Activity }> = [
  { id: 'now', label: '此刻', icon: Activity },
  { id: 'tasks', label: '任务', icon: ListChecks },
  { id: 'ledger', label: '账本', icon: Receipt },
  { id: 'wiring', label: '接线', icon: Plug },
  { id: 'settings', label: '设置', icon: Settings }
];

function Deck({ state }: { state: ViewState }) {
  const now = useNow();
  const [place, setPlace] = useState<Place>({ view: 'now', threadId: null, draft: null });
  const [palette, setPalette] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const nav = useMemo<Nav>(
    () => ({
      place,
      go: view => setPlace(p => ({ ...p, view, draft: null })),
      openThread: threadId => setPlace({ view: 'tasks', threadId, draft: null }),
      compose: draft => setPlace({ view: 'tasks', threadId: null, draft: draft ?? {} })
    }),
    [place]
  );

  useEffect(
    () =>
      on('navigate', to => {
        if (to.threadId) setPlace({ view: 'tasks', threadId: to.threadId, draft: null });
        else if (to.compose) setPlace({ view: 'tasks', threadId: null, draft: {} });
        else if (to.view) setPlace(p => ({ ...p, view: to.view!, draft: null }));
      }),
    []
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key.toLowerCase() === 'k') setPalette(p => !p);
      else if (ctrl && e.key >= '1' && e.key <= '5') nav.go(VIEWS[Number(e.key) - 1].id);
      else if (ctrl && e.key.toLowerCase() === 'n') nav.compose();
      else if (e.key === 'Escape' && !document.querySelector('dialog[open]')) void call('deck.hide');
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nav]);

  const refresh = async () => {
    setRefreshing(true);
    await attempt(() => call('quota.refresh'));
    setRefreshing(false);
  };
  const acts = state.attention.filter(a => a.severity === 'act').length;
  const badge: Partial<Record<DeckView, number>> = { now: acts, tasks: state.activeRuns.length };
  const readAt = Math.max(...Object.values(state.agents).map(a => a.readAtMs));

  return (
    <NavContext.Provider value={nav}>
      <nav className="rail" aria-label="主导航">
        {VIEWS.map((v, i) => (
          <button key={v.id} type="button" aria-current={place.view === v.id ? 'page' : undefined} title={`Ctrl+${i + 1}`} onClick={() => nav.go(v.id)}>
            <v.icon size={19} strokeWidth={1.8} />
            <span>{v.label}</span>
            {(badge[v.id] ?? 0) > 0 && <b data-calm={v.id === 'tasks' || undefined}>{badge[v.id]}</b>}
          </button>
        ))}
      </nav>
      <header className="titlebar">
        <button type="button" className="search" onClick={() => setPalette(true)}>
          <Search size={14} /> 搜索或执行命令 <kbd>Ctrl K</kbd>
        </button>
        <span className="muted status">
          {state.index.busy
            ? `正在读取历史日志 ${state.index.done}/${state.index.total}`
            : readAt > 0
              ? `额度${formatAgo(readAt, now)}更新`
              : ''}
        </span>
        <IconButton label="刷新额度" onClick={() => void refresh()}>
          <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
        </IconButton>
        <IconButton label={state.settings.pinned ? '取消置顶' : '置顶'} aria-pressed={state.settings.pinned} onClick={() => void attempt(() => call('settings.update', { pinned: !state.settings.pinned }))}>
          <Pin size={15} />
        </IconButton>
        <IconButton label="收起（Esc）" onClick={() => void call('deck.hide')}>
          <X size={17} />
        </IconButton>
      </header>
      <div className="content">
        {place.view === 'now' && <NowView state={state} now={now} />}
        {place.view === 'tasks' && <TasksView state={state} now={now} />}
        {place.view === 'ledger' && <LedgerView state={state} />}
        {place.view === 'wiring' && <WiringView state={state} now={now} />}
        {place.view === 'settings' && <SettingsView state={state} />}
      </div>
      {palette && <Palette state={state} nav={nav} onClose={() => setPalette(false)} />}
      <Toasts />
    </NavContext.Provider>
  );
}

function App() {
  const state = useViewState();
  return state && <Deck state={state} />;
}

createRoot(document.getElementById('root')!).render(<App />);
