import React, { useState } from 'react';
import { formatCountdown, formatRelativeAge, isSnapshotStale } from '../../../shared/format';
import { getVisibleAgentIds, resolveQuotaRings } from '../../../shared/quotaRings';
import type { AgentQuotaSnapshot, DailyTokenStat, QuotaWindow } from '../../../shared/types';
import { AGENT_BRAND_COLORS, AgentBadgeTile } from '../../components/AgentIcon';
import { formatCny, isBalanceAgent } from '../../components/balance';
import { UiIcon } from '../../components/UiPrimitives';
import { useCountUp } from '../../components/useCountUp';
import { useNow } from '../../components/useNow';
import { registerWidgetModule, type WidgetModuleProps } from '../registry';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function Mini7DayBars({ stats }: { stats: DailyTokenStat[] }) {
  const maxTokens = Math.max(1, ...stats.map(s => s.totalTokens));
  return (
    <div className="spark-bars" title="近 7 天每日 Token 趋势">
      {stats.map((s, idx) => {
        const h = s.totalTokens > 0 ? Math.max(4, Math.round((s.totalTokens / maxTokens) * 22)) : 3;
        const isLatest = idx === stats.length - 1;
        return (
          <div
            key={s.date}
            className={`spark-bar ${s.totalTokens > 0 ? '' : 'empty'}`}
            title={`${s.date}: ${formatTokens(s.totalTokens)} tok ($${s.costUsd.toFixed(2)})`}
            style={{
              height: h,
              animationDelay: `${120 + idx * 35}ms`,
              opacity: s.totalTokens > 0 ? (isLatest ? 1 : 0.32 + (idx / stats.length) * 0.4) : 1
            }}
          />
        );
      })}
    </div>
  );
}

/** Which ring layer (5h outer / weekly inner) a quota window feeds in the capsule. */
function windowLayer(w: QuotaWindow, rings: ReturnType<typeof resolveQuotaRings>): 'outer' | 'inner' | null {
  if (rings.mode === 'dual') {
    if (rings.outer.id === w.id) return 'outer';
    if (rings.inner.id === w.id) return 'inner';
  } else if (rings.mode === 'single' && rings.single.id === w.id) {
    return 'outer';
  }
  return null;
}

function AgentCard({ snap, now }: { snap: AgentQuotaSnapshot; now: number }) {
  const [expandedPools, setExpandedPools] = useState(false);
  const bottleneck = snap.bottleneckPercent;
  const visibleWindows = expandedPools ? snap.windows : snap.windows.slice(0, 2);
  const hasMoreWindows = snap.windows.length > 2;
  const rings = resolveQuotaRings(snap.windows);
  const balanceMode = isBalanceAgent(snap);
  const balance = balanceMode && typeof snap.balanceCny === 'number' ? snap.balanceCny : null;
  const animatedBottleneck = useCountUp(balanceMode ? null : bottleneck);
  const animatedBalance = useCountUp(balance);
  const sevenDayCny = snap.sevenDayStats.reduce((sum, d) => sum + (d.costCny ?? 0), 0);

  const statusText =
    snap.activityState === 'waiting_approval'
      ? '待审批'
      : snap.activityState === 'running'
        ? '运行中'
        : '空闲';

  const statusBadgeClass =
    snap.activityState === 'waiting_approval'
      ? 'warn'
      : snap.activityState === 'running'
        ? 'ok'
        : '';

  const heroClass =
    bottleneck !== null ? (bottleneck < 15 ? 'danger' : bottleneck < 35 ? 'warn' : '') : '';

  const sourceLabel =
    snap.dataSource === 'official'
      ? '官方实时'
      : snap.dataSource === 'local_estimate'
        ? '本地测算'
        : snap.lastUpdatedMs === 0
          ? '同步中'
          : '离线';

  const updatedAgo = formatRelativeAge(snap.lastUpdatedMs, now);
  const stale = isSnapshotStale(snap.lastUpdatedMs, now);

  const sourceDot =
    snap.dataSource === 'official'
      ? 'official'
      : snap.dataSource === 'local_estimate'
        ? 'estimate'
        : snap.lastUpdatedMs === 0
          ? ''
          : 'offline';

  return (
    <div
      className="card agent-card"
      style={{ '--brand': AGENT_BRAND_COLORS[snap.agent].color } as React.CSSProperties}
    >
      <div className="row-between" style={{ alignItems: 'flex-start' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <AgentBadgeTile agent={snap.agent} size={34} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
            <div className="row-wrap" style={{ gap: 6 }}>
              <span className="agent-name">{snap.displayName}</span>
              <span className={`badge-pill ${statusBadgeClass}`}>
                {statusBadgeClass && <span className="live-dot" />}
                {statusText}
              </span>
            </div>
            <div className="agent-meta">
              <span>{balanceMode ? 'DeepSeek 预付费' : snap.planLabel || '默认配额计划'}</span>
              <span className={`source-dot ${sourceDot}`} />
              <span
                className={stale ? 'stale-text' : undefined}
                title={snap.lastUpdatedMs ? `数据更新于 ${new Date(snap.lastUpdatedMs).toLocaleString('zh-CN', { hour12: false })}` : undefined}
              >
                {sourceLabel}
                {updatedAgo ? ` · ${updatedAgo}` : ''}
              </span>
            </div>
          </div>
        </div>

        <div style={{ textAlign: 'right', flexShrink: 0 }}>
          <div className={`hero-metric ${heroClass}`}>
            {balanceMode ? (
              animatedBalance !== null ? (
                <>
                  <span className="pct-unit" style={{ marginLeft: 0, marginRight: 1 }}>¥</span>
                  {animatedBalance.toFixed(2)}
                </>
              ) : (
                '--'
              )
            ) : animatedBottleneck !== null ? (
              <>
                {Math.round(animatedBottleneck)}
                <span className="pct-unit">%</span>
              </>
            ) : (
              '--'
            )}
          </div>
          <div className="hero-caption">{balanceMode ? '剩余额度' : '短板余量'}</div>
        </div>
      </div>

      {snap.windows.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {visibleWindows.map(w => {
            const layer = windowLayer(w, rings);
            const fillClass =
              w.remainingPercent < 15 ? 'danger' : w.remainingPercent < 35 ? 'warn' : layer === 'inner' ? 'inner' : '';
            const resetStr = formatCountdown(w.resetsAtMs, now);
            return (
              <div key={w.id} className="quota-row">
                <div className="quota-row-head">
                  <span className="quota-label" title={layer ? `胶囊${layer === 'outer' ? '外环' : '内环'}` : undefined}>
                    {layer && (
                      <span
                        className="layer-swatch"
                        style={{ background: layer === 'outer' ? 'var(--ring-outer)' : 'var(--ring-inner)' }}
                      />
                    )}
                    {balanceMode ? '账户余额' : w.label}
                  </span>
                  {balanceMode && balance !== null ? (
                    <span className="quota-value">
                      <b>{formatCny(balance)}</b>
                      {snap.balanceCeilingCny ? ` / 上限 ${formatCny(snap.balanceCeilingCny, true)}` : ''}
                    </span>
                  ) : (
                    <span className="quota-value">
                      <b>{w.remainingPercent.toFixed(1)}%</b>
                      {resetStr ? ` · ${resetStr}后重置` : ''}
                    </span>
                  )}
                </div>
                <div className="progress-track">
                  <div
                    className={`progress-fill ${fillClass}`}
                    style={{ width: `${Math.max(0, Math.min(100, w.remainingPercent))}%` }}
                  />
                </div>
              </div>
            );
          })}
          {hasMoreWindows && (
            <button
              className="btn sm ghost"
              style={{ alignSelf: 'flex-start', padding: '0 4px', height: 20, fontSize: 10.5 }}
              onClick={() => setExpandedPools(v => !v)}
            >
              {expandedPools ? '收起模型池' : `展开全部 ${snap.windows.length} 个配额池`}
              <span className={`chevron ${expandedPools ? 'open' : ''}`}>
                <UiIcon name="down" size={11} />
              </span>
            </button>
          )}
        </div>
      ) : (
        <div className="recessed-box muted">
          {snap.error || (snap.lastUpdatedMs === 0 ? '正在同步配额数据…' : '暂无可用额度窗口')}
        </div>
      )}

      <div className="card-footer">
        <div className="stat-inline">
          <span>今日</span>
          <b>{formatTokens(snap.todayStats.totalTokens)}</b>
          <span className="stat-sep">·</span>
          <span>7日</span>
          <b>{formatTokens(snap.sevenDayTotalTokens)}</b>
          <span className="stat-sep">·</span>
          <span>
            {balanceMode
              ? `7日消费 ${formatCny(sevenDayCny, true)}`
              : `~$${snap.sevenDayTotalCostUsd.toFixed(2)}`}
          </span>
        </div>
        <div style={{ width: 70, flexShrink: 0 }}>
          <Mini7DayBars stats={snap.sevenDayStats} />
        </div>
      </div>
    </div>
  );
}

const MAX_SESSIONS_SHOWN = 6;

/** "前置窗口" button that tells you when the window could not be found instead of silently doing nothing. */
function FocusButton({ onFocus }: { onFocus: () => Promise<boolean> }) {
  const [result, setResult] = useState<'idle' | 'busy' | 'missing'>('idle');
  React.useEffect(() => {
    if (result !== 'missing') return;
    const t = window.setTimeout(() => setResult('idle'), 2500);
    return () => window.clearTimeout(t);
  }, [result]);
  return (
    <button
      className={`btn sm ${result === 'missing' ? 'danger' : ''}`}
      disabled={result === 'busy'}
      title={result === 'missing' ? '没找到这个窗口，可能已关闭' : '把这个会话的窗口切到最前'}
      onClick={async () => {
        setResult('busy');
        let ok = false;
        try {
          ok = await onFocus();
        } catch {
          ok = false;
        }
        setResult(ok ? 'idle' : 'missing');
      }}
    >
      {result === 'missing' ? '未找到窗口' : '前置窗口'}
    </button>
  );
}

const OverviewModule: React.FC<WidgetModuleProps> = ({ state }) => {
  const now = useNow();
  const agents = getVisibleAgentIds(state.settings);
  const visibleSessions = state.sessions.filter(s => Boolean(state.settings.enabledAgents?.[s.agent] ?? true));

  return (
    <div className="stagger" style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
      {agents.map(id => (
        <AgentCard key={id} snap={state.snapshots[id]} now={now} />
      ))}

      <div className="card">
        <div className="card-title">
          <span>活跃会话与窗口跳转</span>
          <span className="badge-pill">{visibleSessions.length} 个对象</span>
        </div>
        {visibleSessions.length === 0 ? (
          <div className="empty-state">暂未检测到运行中的 Agent 窗口或会话。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {visibleSessions.slice(0, MAX_SESSIONS_SHOWN).map(s => (
              <div key={s.id} className="recessed-box row-between session-row" style={{ fontSize: 11 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                  <AgentBadgeTile agent={s.agent} size={24} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {s.title}
                    </div>
                    {s.detail && <div className="muted" style={{ fontSize: 10.5 }}>{s.detail}</div>}
                  </div>
                </div>
                <div className="row-wrap" style={{ gap: 5, flexShrink: 0 }}>
                  <span
                    className={`badge-pill ${
                      s.status === 'waiting_approval' ? 'warn' : s.status === 'running' ? 'ok' : ''
                    }`}
                  >
                    {s.status === 'waiting_approval' ? '待审批' : s.status === 'running' ? '运行中' : '就绪'}
                  </span>
                  <FocusButton
                    onFocus={() =>
                      window.agentFlyout.focusWindow({
                        hwnd: s.hwnd,
                        agent: s.agent,
                        workspacePath: s.workspacePath
                      })
                    }
                  />
                </div>
              </div>
            ))}
            {visibleSessions.length > MAX_SESSIONS_SHOWN && (
              <div className="muted" style={{ fontSize: 10.5, paddingLeft: 2 }}>
                另有 {visibleSessions.length - MAX_SESSIONS_SHOWN} 个会话未显示
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

registerWidgetModule({
  meta: {
    id: 'overview',
    title: '额度与活跃会话',
    shortTitle: '概览',
    description: '多端瓶颈配额环、重置倒计时、7日 Token 趋势及一键窗口跳转',
    defaultEnabled: true,
    placement: 'primary_tab'
  },
  Component: OverviewModule
});
