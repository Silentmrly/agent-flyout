import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FullStatePayload } from '../../shared/types';
import { getRegisteredModules } from '../modules/registry';
import { workspaceLabels } from '../../shared/format';
import { SettingsDrawer } from './SettingsDrawer';
import { UiIcon } from './UiPrimitives';
import { usePersistentState } from './usePersistentState';

interface Props {
  state: FullStatePayload;
}

export const FlyoutShell: React.FC<Props> = ({ state }) => {
  const modules = useMemo(
    () => getRegisteredModules(state.settings.enabledModules, state.settings.moduleOrder),
    [state.settings.enabledModules, state.settings.moduleOrder]
  );
  const unreadTotal = useMemo(
    () => state.channels.reduce((sum, ch) => sum + (ch.unreadCount || 0), 0),
    [state.channels]
  );

  // Collapsing to the capsule unmounts this panel; remember the tab so reopening lands where you left off.
  const [activeTab, setActiveTab] = usePersistentState<string>('activeTab', modules[0]?.meta.id || 'overview');
  const wsLabels = useMemo(() => workspaceLabels(state.recentWorkspaces), [state.recentWorkspaces]);
  const [showSettings, setShowSettings] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const dragRef = useRef<{ active: boolean; moved: boolean; startX: number; startY: number; lastX: number; lastY: number }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0
  });

  const currentMod = modules.find(m => m.meta.id === activeTab) || modules[0];
  const ActiveComponent = currentMod?.Component;
  const activeId = currentMod?.meta.id;

  const tabsRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [indicator, setIndicator] = useState({ left: 0, width: 0, animate: false });

  // Sliding segmented-tab indicator: measure the active button and follow it.
  useLayoutEffect(() => {
    const container = tabsRef.current;
    if (!container || !activeId) return;
    const measure = (animate: boolean) => {
      const btn = container.querySelector<HTMLElement>(`[data-tab-id="${activeId}"]`);
      if (!btn) return;
      setIndicator(prev => {
        const next = { left: btn.offsetLeft, width: btn.offsetWidth, animate: animate && prev.width > 0 };
        return prev.left === next.left && prev.width === next.width && prev.animate === next.animate ? prev : next;
      });
    };
    measure(true);
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(container);
    return () => ro.disconnect();
  }, [activeId, showSettings, modules, unreadTotal]);

  // Keyboard: Esc = leave settings / collapse to capsule, Ctrl+1..9 = switch tab, Ctrl+R = refresh quotas.
  const handleRefreshRef = useRef<() => void>(() => {});
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
      if (e.key === 'Escape') {
        if (typing) {
          target!.blur();
          return;
        }
        e.preventDefault();
        if (showSettings) setShowSettings(false);
        else void window.agentFlyout.setWindowMode('capsule');
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && /^[1-9]$/.test(e.key)) {
        const mod = modules[Number(e.key) - 1];
        if (mod) {
          e.preventDefault();
          setShowSettings(false);
          setActiveTab(mod.meta.id);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r' && !typing) {
        e.preventDefault();
        handleRefreshRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modules, showSettings]);

  // Reset scroll position when switching views so each tab starts at the top.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [activeId, showSettings]);

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Use closest() so clicks on an icon <svg>/<path> inside a button don't start a window drag.
    if ((e.target as Element).closest('button, select, option, input, a')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { active: true, moved: false, startX: e.screenX, startY: e.screenY, lastX: e.screenX, lastY: e.screenY };
  };

  const handleHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    // Same 3px dead-zone as the capsule, so a plain click on the header doesn't commit a drag / re-dock.
    if (!d.moved) {
      if (Math.hypot(e.screenX - d.startX, e.screenY - d.startY) < 3) return;
      d.moved = true;
    }
    const dx = e.screenX - d.lastX;
    const dy = e.screenY - d.lastY;
    d.lastX = e.screenX;
    d.lastY = e.screenY;
    if (dx !== 0 || dy !== 0) {
      window.agentFlyout.moveWindowBy(dx, dy);
    }
  };

  const handleHeaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (dragRef.current.moved) window.agentFlyout.commitWindowDrag();
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await window.agentFlyout.refreshAll();
    } catch {
      // refresh failures surface per-agent via snapshot.error
    } finally {
      setRefreshing(false);
    }
  };

  handleRefreshRef.current = () => void handleRefresh();

  // Standard tablist keys: ←/→ move between tabs, Home/End jump to the ends; focus follows.
  const handleTabsKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) || modules.length === 0) return;
    e.preventDefault();
    const idx = Math.max(0, modules.findIndex(m => m.meta.id === activeId));
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? modules.length - 1
          : (idx + (e.key === 'ArrowRight' ? 1 : -1) + modules.length) % modules.length;
    const id = modules[next].meta.id;
    setActiveTab(id);
    window.requestAnimationFrame(() => tabsRef.current?.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)?.focus());
  };

  return (
    <div className="flyout-shell">
      <div
        className="flyout-header"
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
        onPointerCancel={handleHeaderPointerUp}
      >
        <div className="flyout-title-row">
          <span className="brand-mark" aria-hidden="true">
            <UiIcon name="sparkle" size={13} />
          </span>
          <span className="flyout-logo">Agent Flyout</span>
          <select
            className="workspace-select"
            aria-label="当前主工作区"
            value={state.settings.activeWorkspace || ''}
            onChange={e => void window.agentFlyout.updateSettings({ activeWorkspace: e.target.value || null })}
            title={state.settings.activeWorkspace ? `当前主工作区：${state.settings.activeWorkspace}` : '选择当前主工作区'}
          >
            <option value="">全局视角</option>
            {state.recentWorkspaces.map(ws => (
              <option key={ws} value={ws} title={ws}>
                {wsLabels.get(ws) || ws}
              </option>
            ))}
          </select>
        </div>

        <div className="header-actions">
          <button
            className="icon-btn"
            onClick={() => void handleRefresh()}
            title="立即刷新全部额度 (Ctrl+R)"
            aria-label="立即刷新全部额度"
          >
            <UiIcon name="refresh" size={14} className={refreshing ? 'spin' : undefined} />
          </button>
          <button
            className={`icon-btn ${state.settings.pinned ? 'active' : ''}`}
            onClick={() => void window.agentFlyout.updateSettings({ pinned: !state.settings.pinned })}
            title={state.settings.pinned ? '已图钉固定常开（点击取消）' : '图钉固定常开'}
            aria-label="图钉固定常开"
            aria-pressed={state.settings.pinned}
          >
            <UiIcon name="pin" size={14} />
          </button>
          <button
            className={`icon-btn ${showSettings ? 'active' : ''}`}
            aria-pressed={showSettings}
            onClick={() => setShowSettings(v => !v)}
            title="设置与挂载管理"
            aria-label="设置与挂载管理"
          >
            <UiIcon name="settings" size={14} />
          </button>
          <button
            className="icon-btn"
            onClick={() => void window.agentFlyout.setWindowMode('capsule')}
            title="收起为悬浮胶囊 (Esc)"
            aria-label="收起为悬浮胶囊"
          >
            <UiIcon name="collapse" size={14} />
          </button>
        </div>
      </div>

      {!showSettings && (
        <div className="flyout-tabs" ref={tabsRef} role="tablist" aria-label="功能页签" onKeyDown={handleTabsKeyDown}>
          <span
            className="tab-indicator"
            aria-hidden="true"
            style={{
              width: indicator.width,
              transform: `translateX(${indicator.left}px)`,
              opacity: indicator.width > 0 ? 1 : 0,
              transition: indicator.animate ? undefined : 'none'
            }}
          />
          {modules.map(m => {
            const isActive = currentMod?.meta.id === m.meta.id;
            return (
              <button
                key={m.meta.id}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                data-tab-id={m.meta.id}
                className={`tab-btn ${isActive ? 'active' : ''}`}
                onClick={() => setActiveTab(m.meta.id)}
                title={`${m.meta.description}${modules.indexOf(m) < 9 ? `（Ctrl+${modules.indexOf(m) + 1}）` : ''}`}
              >
                {m.meta.shortTitle}
                {m.meta.id === 'collab' && unreadTotal > 0 ? (
                  <span className="tab-count">{unreadTotal > 99 ? '99+' : unreadTotal}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      <div className="flyout-body" ref={bodyRef}>
        {showSettings ? (
          <div className="view-enter" key="__settings">
            <SettingsDrawer state={state} onClose={() => setShowSettings(false)} />
          </div>
        ) : ActiveComponent ? (
          <div className="view-enter" key={currentMod.meta.id}>
            <ActiveComponent
              state={state}
              onRefresh={() => void handleRefresh()}
              onSwitchModule={id => {
                setShowSettings(false);
                setActiveTab(id);
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
};
