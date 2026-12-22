import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { AGENTS } from '../../shared/agents';
import type { AgentSnapshot } from '../../shared/domain';
import { describeForecast, projectHorizon, type AgentForecast, type Horizon as Projection, type PoolForecast } from '../../shared/forecast';
import { formatClock, formatDuration, formatDurationShort } from '../../shared/format';
import { DAY, HOUR } from '../../shared/time';
import { AgentIcon } from '../ui/AgentIcon';

const LANE = 46;
const PAD = 7;

export const RANGES = [
  { value: 6 * HOUR, label: '6 小时' },
  { value: 24 * HOUR, label: '24 小时' },
  { value: 7 * DAY, label: '7 天' }
];

interface Lane {
  key: string;
  snap: AgentSnapshot;
  pool: PoolForecast;
  name: string;
  first: boolean;
  plan: Projection;
}

function ticks(from: number, span: number): Array<{ at: number; label: string }> {
  const step = span <= 6 * HOUR ? HOUR : span <= DAY ? 4 * HOUR : DAY;
  const d = new Date(from);
  d.setMinutes(0, 0, 0);
  d.setHours(step >= DAY ? 0 : Math.ceil((d.getHours() + 1) / (step / HOUR)) * (step / HOUR));
  if (step >= DAY) d.setDate(d.getDate() + 1);
  const out = [];
  for (let at = d.getTime(); at < from + span; ) {
    const t = new Date(at);
    const midnight = t.getHours() === 0;
    out.push({ at, label: midnight ? (step >= DAY ? `周${'日一二三四五六'[t.getDay()]}` : '明天') : `${t.getHours()}:00` });
    if (step >= DAY) {
      t.setDate(t.getDate() + 1); // calendar days, so clock changes don't shift the grid
      at = t.getTime();
    } else at += step;
  }
  return out;
}

function levelAt(p: Projection, at: number): number {
  let prev = p.levels[0];
  for (const point of p.levels) {
    if (point.atMs > at) {
      const span = point.atMs - prev.atMs;
      return span <= 0 ? prev.level : prev.level + ((point.level - prev.level) * (at - prev.atMs)) / span;
    }
    prev = point;
  }
  return prev.level;
}

/**
 * The signature picture: every agent's quota played forward at its current pace, on one clock.
 * A falling edge is work, a gap is waiting, a jump is a refill.
 */
export function Horizon({ agents, now, span }: { agents: AgentSnapshot[]; now: number; span: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);

  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(200, e.contentRect.width)));
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, []);

  const lanes = useMemo(
    () =>
      agents.flatMap(snap =>
        snap.forecast.pools.map((pool, i): Lane => ({
          key: `${snap.agent}:${pool.pool ?? ''}`,
          snap,
          pool,
          name: snap.forecast.pools.length > 1 && pool.pool ? `${AGENTS[snap.agent].name} · ${pool.pool}` : AGENTS[snap.agent].name,
          first: i === 0,
          plan: projectHorizon(pool, now, span)
        }))
      ),
    [agents, now, span]
  );
  const blind = agents.filter(a => a.forecast.pools.length === 0);
  const x = (at: number) => ((at - now) / span) * width;
  const grid = ticks(now, span);
  const at = hover === null ? null : now + (hover / width) * span;
  const move = (e: PointerEvent<HTMLDivElement>) => setHover(Math.min(width, Math.max(0, e.clientX - e.currentTarget.getBoundingClientRect().left)));

  return (
    <div className="horizon">
      <div className="hz-names">
        {lanes.map(l => (
          <LaneName key={l.key} lane={l} now={now} />
        ))}
        {blind.map(s => (
          <div key={s.agent} className="hz-name">
            <AgentIcon agent={s.agent} size={18} />
            <div>
              <strong>{AGENTS[s.agent].name}</strong>
              <span>{s.error ?? '还没有读到额度'}</span>
            </div>
          </div>
        ))}
      </div>
      <div ref={box} className="hz-plot" onPointerMove={move} onPointerLeave={() => setHover(null)}>
        {lanes.map(l => (
          <LanePlot key={l.key} lane={l} width={width} x={x} now={now} grid={grid.map(g => g.at)} />
        ))}
        {blind.map(s => (
          <div key={s.agent} className="hz-blind">没有数据可以推算</div>
        ))}
        <div className="hz-axis" aria-hidden="true">
          <span style={{ left: 0 }}>现在</span>
          {grid
            .filter(g => x(g.at) > 44 && x(g.at) < width - 14)
            .map(g => (
              <span key={g.at} style={{ left: x(g.at), transform: 'translateX(-50%)' }}>
                {g.label}
              </span>
            ))}
        </div>
        {at !== null && (
          <>
            <i className="hz-cursor" style={{ left: hover! }} />
            <div className="tip" style={hover! > width / 2 ? { right: width - hover! + 12 } : { left: hover! + 12 }}>
              <strong>{formatClock(at, now)}</strong>
              {lanes.map(l => {
                const level = levelAt(l.plan, at);
                return (
                  <div key={l.key}>
                    <i style={{ background: AGENTS[l.snap.agent].color }} />
                    <span>{l.name}</span>
                    <b>{level < 0.5 ? '用尽' : `约 ${Math.round(level)}%`}</b>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function LaneName({ lane: { snap, pool, name, first }, now }: { lane: Lane; now: number }) {
  const f: AgentForecast = { pools: [pool], binding: pool.binding, runwayMs: pool.runwayMs, blockedUntilMs: pool.blockedUntilMs, verdict: pool.binding.verdict };
  const tone = f.verdict === 'empty' ? 'bad' : f.verdict === 'runs_out' ? 'warn' : '';
  const detail = [
    snap.planLabel,
    ...pool.windows.map(w => `${w.label} 剩 ${Math.round(w.remaining)}%${w.resetsAtMs ? `，${formatClock(w.resetsAtMs, now)} 重置` : ''}`),
    snap.source === 'estimate' ? '按本机日志估算，不是官方读数' : null,
    snap.stale ? `刷新失败，显示的是上次读数：${snap.error ?? ''}` : null
  ].filter(Boolean);
  return (
    <div className="hz-name" title={detail.join('\n')}>
      {first ? <AgentIcon agent={snap.agent} size={18} /> : <i className="hz-indent" />}
      <div>
        <strong>
          {first ? AGENTS[snap.agent].name : pool.pool}
          {first && name !== AGENTS[snap.agent].name && <small>{pool.pool}</small>}
          <em>{Math.round(pool.binding.remaining)}%</em>
          {snap.source === 'estimate' && <small>估算</small>}
          {snap.stale && <small>旧读数</small>}
        </strong>
        <span data-tone={tone}>{describeForecast(f, now)}</span>
      </div>
    </div>
  );
}

function LanePlot({ lane, width, x, now, grid }: { lane: Lane; width: number; x(at: number): number; now: number; grid: number[] }) {
  const { color } = AGENTS[lane.snap.agent];
  const y = (level: number) => PAD + (1 - level / 100) * (LANE - 2 * PAD);
  const base = LANE - PAD;
  const line = lane.plan.levels.map((p, i) => `${i ? 'L' : 'M'}${x(p.atMs).toFixed(1)} ${y(p.level).toFixed(1)}`).join('');
  const dry = lane.plan.segments.filter(s => s.state === 'dry');
  const labels: ReactNode[] = [];
  for (const s of dry) {
    const w = x(s.toMs) - x(s.fromMs);
    if (w < 30) continue;
    labels.push(
      <text key={s.fromMs} x={x(s.fromMs) + w / 2} y={LANE / 2 + 4} textAnchor="middle">
        {w > 96 ? `停 ${formatDuration(s.toMs - s.fromMs)}` : formatDurationShort(s.toMs - s.fromMs)}
      </text>
    );
  }
  return (
    <svg width={width} height={LANE} role="img" aria-label={`${lane.name}：${dry.length ? `预计 ${formatClock(dry[0].fromMs, now)} 用尽` : '这段时间内不会用尽'}`}>
      {grid.map(g => (
        <line key={g} x1={x(g)} x2={x(g)} y1="0" y2={LANE} className="hz-grid" />
      ))}
      <line x1="0" x2={width} y1={base} y2={base} className="hz-base" />
      <path d={`${line}L${width} ${base}L0 ${base}Z`} fill={color} opacity="0.16" />
      <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
      {dry.map(s => (
        <rect key={s.fromMs} className="hz-dry" x={x(s.fromMs)} y={PAD} width={Math.max(2, x(s.toMs) - x(s.fromMs))} height={LANE - 2 * PAD} rx="3" />
      ))}
      {labels}
    </svg>
  );
}
