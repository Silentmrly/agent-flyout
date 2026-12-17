import React, { useEffect, useRef } from 'react';
import { formatCountdown, formatRelativeAge } from '../../shared/format';
import { getVisibleAgentIds, resolveQuotaRings } from '../../shared/quotaRings';
import type { AgentQuotaSnapshot, FullStatePayload } from '../../shared/types';
import { AgentIcon } from './AgentIcon';
import { AlertBubble } from './AlertBubble';
import { useCountUp } from './useCountUp';
import { useNow } from './useNow';
import { formatCny, isBalanceAgent } from './balance';

interface Props {
  state: FullStatePayload;
}

function ringLayerColor(remainingPercent: number, layer: 'outer' | 'inner'): string {
  if (remainingPercent < 15) return 'var(--danger)';
  if (remainingPercent < 35) return 'var(--warning)';
  return layer === 'outer' ? 'var(--ring-outer)' : 'var(--ring-inner)';
}

function pctTone(p: number | null): string {
  if (p === null) return 'empty';
  if (p < 15) return 'danger';
  if (p < 35) return 'warn';
  return '';
}

function RingArc({
  cx,
  cy,
  r,
  strokeWidth,
  pct,
  color
}: {
  cx: number;
  cy: number;
  r: number;
  strokeWidth: number;
  pct: number | null;
  color: string;
}) {
  const c = 2 * Math.PI * r;
  const clamped = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  const offset = c - (clamped / 100) * c;
  return (
    <>
      <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--ring-track)" strokeWidth={strokeWidth} />
      {pct !== null && clamped > 0.2 && (
        <circle
          className="ring-arc"
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeDasharray={c}
          strokeDashoffset={offset}
          strokeLinecap="round"
          style={{ '--ring-c': c, '--ring-offset': offset } as React.CSSProperties}
        />
      )}
    </>
  );
}

function resetSuffix(resetsAtMs: number | null, now: number): string {
  const s = formatCountdown(resetsAtMs, now);
  return s ? `，${s}后重置` : '';
}

function MiniQuotaRing({ snap, index, now }: { snap: AgentQuotaSnapshot; index: number; now: number }) {
  const size = 34;
  const center = size / 2;
  const resolved = resolveQuotaRings(snap.windows);

  let dotClass = '';
  if (snap.activityState === 'waiting_approval') dotClass = 'waiting_approval';
  else if (snap.activityState === 'running') dotClass = 'running';
  else if (snap.bottleneckPercent !== null && snap.bottleneckPercent < 15) dotClass = 'low_quota';

  const balanceMode = isBalanceAgent(snap);
  const balance = balanceMode && typeof snap.balanceCny === 'number' ? snap.balanceCny : null;

  const ringLines = balanceMode
    ? balance !== null
      ? [
          `• 剩余额度: ${formatCny(balance)}`,
          snap.balanceCeilingCny ? `• 参考上限: ${formatCny(snap.balanceCeilingCny)}（圆环按此比例绘制）` : ''
        ].filter(Boolean)
      : [`• ${snap.error || '暂未读取到账户余额'}`]
    : resolved.mode === 'dual'
      ? [
          `• 外环 5h (${resolved.outer.label}): 剩余 ${resolved.outer.remainingPercent.toFixed(1)}%${resetSuffix(resolved.outer.resetsAtMs, now)}`,
          `• 内环 周 (${resolved.inner.label}): 剩余 ${resolved.inner.remainingPercent.toFixed(1)}%${resetSuffix(resolved.inner.resetsAtMs, now)}`
        ]
      : resolved.mode === 'single'
        ? [`• 配额 (${resolved.single.label}): 剩余 ${resolved.single.remainingPercent.toFixed(1)}%${resetSuffix(resolved.single.resetsAtMs, now)}`]
        : ['• 暂无可用配额窗口'];

  const tooltipLines = [
    `${snap.displayName}${snap.planLabel && !balanceMode ? ` (${snap.planLabel})` : ''}`,
    ...ringLines,
    `今日 Token: ${snap.todayStats.totalTokens.toLocaleString()}`,
    snap.lastUpdatedMs ? `数据更新于 ${formatRelativeAge(snap.lastUpdatedMs, now)}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const iconSize = resolved.mode === 'dual' ? 13 : 15;
  const animatedPct = useCountUp(balanceMode ? null : snap.bottleneckPercent);
  const animatedBalance = useCountUp(balance);

  return (
    <div className="capsule-badge" title={tooltipLines} style={{ animationDelay: `${index * 60}ms` }}>
      <div className="capsule-ring" style={{ width: size, height: size }}>
        <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
          {resolved.mode === 'dual' ? (
            <>
              <RingArc
                cx={center}
                cy={center}
                r={15.3}
                strokeWidth={2.6}
                pct={resolved.outer.remainingPercent}
                color={ringLayerColor(resolved.outer.remainingPercent, 'outer')}
              />
              <RingArc
                cx={center}
                cy={center}
                r={11.3}
                strokeWidth={2.4}
                pct={resolved.inner.remainingPercent}
                color={ringLayerColor(resolved.inner.remainingPercent, 'inner')}
              />
            </>
          ) : resolved.mode === 'single' ? (
            <RingArc
              cx={center}
              cy={center}
              r={14.6}
              strokeWidth={2.8}
              pct={resolved.single.remainingPercent}
              color={ringLayerColor(resolved.single.remainingPercent, 'outer')}
            />
          ) : (
            <RingArc cx={center} cy={center} r={14.6} strokeWidth={2.4} pct={null} color="var(--ring-track)" />
          )}
        </svg>
        <span className="capsule-ring-icon">
          <AgentIcon agent={snap.agent} size={iconSize} />
        </span>
        {dotClass && <span className={`status-dot ${dotClass}`} />}
      </div>
      <span className={`capsule-pct ${balanceMode && balance === null ? 'empty' : pctTone(snap.bottleneckPercent)}`}>
        {balanceMode ? (
          animatedBalance !== null ? (
            <span className="capsule-money">{formatCny(animatedBalance, true)}</span>
          ) : (
            '--'
          )
        ) : animatedPct !== null ? (
          <>
            {Math.round(animatedPct)}
            <span className="pct-unit">%</span>
          </>
        ) : (
          '--'
        )}
      </span>
    </div>
  );
}

export const CapsuleBar: React.FC<Props> = ({ state }) => {
  const pillBoxRef = useRef<HTMLDivElement | null>(null);
  const pillContentRef = useRef<HTMLDivElement | null>(null);
  const alertWrapRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startScreenX: number;
    startScreenY: number;
    lastScreenX: number;
    lastScreenY: number;
  }>({
    active: false,
    moved: false,
    startScreenX: 0,
    startScreenY: 0,
    lastScreenX: 0,
    lastScreenY: 0
  });

  const visibleAgents = getVisibleAgentIds(state.settings);
  const now = useNow(60_000);

  const snapSignature = visibleAgents
    .map(id => {
      const s = state.snapshots[id];
      return `${s.bottleneckPercent}-${s.windows.length}-${s.balanceCny ?? ''}`;
    })
    .join('|');

  useEffect(() => {
    const pillBoxEl = pillBoxRef.current;
    const pillEl = pillContentRef.current;
    if (!pillBoxEl || !pillEl) return;
    const alertEl = alertWrapRef.current;

    const report = () => {
      const pillW = Math.ceil(pillBoxEl.offsetWidth + 2);
      const pillH = Math.ceil(pillBoxEl.offsetHeight + 2);
      const alertW = alertEl ? Math.ceil(alertEl.offsetWidth + 2) : 0;
      const alertH = alertEl ? Math.ceil(alertEl.offsetHeight + 2) : 0;
      if (pillW > 0 && pillH > 0) {
        window.agentFlyout.reportCapsuleLayout(pillW, pillH, alertW, alertH);
      }
    };

    report();
    const ro = new ResizeObserver(report);
    ro.observe(pillEl);
    ro.observe(pillBoxEl);
    if (alertEl) ro.observe(alertEl);
    return () => ro.disconnect();
  }, [visibleAgents.join(','), state.settings.clickThrough, state.activeAlert?.id, snapSignature]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      startScreenX: e.screenX,
      startScreenY: e.screenY,
      lastScreenX: e.screenX,
      lastScreenY: e.screenY
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    const totalDist = Math.hypot(e.screenX - d.startScreenX, e.screenY - d.startScreenY);
    if (totalDist >= 3 && !d.moved) {
      d.moved = true;
      e.currentTarget.classList.add('dragging');
    }
    if (d.moved) {
      const dx = e.screenX - d.lastScreenX;
      const dy = e.screenY - d.lastScreenY;
      d.lastScreenX = e.screenX;
      d.lastScreenY = e.screenY;
      if (dx !== 0 || dy !== 0) {
        window.agentFlyout.moveWindowBy(dx, dy);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    d.active = false;
    e.currentTarget.classList.remove('dragging');
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (d.moved) {
      window.agentFlyout.commitWindowDrag();
    } else if (e.button === 0) {
      // Anti-accidental trigger: only left-click (<3px movement) opens flyout
      void window.agentFlyout.setWindowMode('flyout');
    }
  };

  return (
    <div
      className="capsule-stage"
      onMouseEnter={() => window.agentFlyout.setEdgeHover(true)}
      onMouseLeave={() => window.agentFlyout.setEdgeHover(false)}
    >
      <div
        ref={pillBoxRef}
        className={`capsule-pill ${state.settings.clickThrough ? 'click-through' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={e => {
          // System interrupted the gesture: finish any in-progress drag, never treat it as a click.
          const d = dragRef.current;
          if (!d.active) return;
          d.active = false;
          e.currentTarget.classList.remove('dragging');
          if (d.moved) window.agentFlyout.commitWindowDrag();
        }}
        onContextMenu={e => {
          e.preventDefault();
          window.agentFlyout.showContextMenu();
        }}
        title={
          state.settings.clickThrough
            ? '鼠标穿透已开启 (Alt+Shift+X 关闭)'
            : state.settings.edgeDockEnabled
              ? '左键单击展开面板 · 拖拽靠近边缘可贴边收起 · 右键菜单'
              : '左键单击展开面板 · 拖拽移动位置 · 右键菜单'
        }
      >
        <div ref={pillContentRef} className="capsule-row">
          {visibleAgents.map((id, idx) => (
            <React.Fragment key={id}>
              {idx > 0 && <span className="capsule-divider" />}
              <MiniQuotaRing snap={state.snapshots[id]} index={idx} now={now} />
            </React.Fragment>
          ))}
          {state.settings.clickThrough && (
            <span className="capsule-flag">穿透</span>
          )}
        </div>
      </div>

      {state.activeAlert && (
        <div ref={alertWrapRef}>
          <AlertBubble
            alert={state.activeAlert}
            soundEnabled={state.settings.soundOnApproval}
          />
        </div>
      )}
    </div>
  );
};
