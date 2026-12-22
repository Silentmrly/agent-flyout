import { useLayoutEffect, useRef, useState } from 'react';
import { AGENTS, AGENT_IDS, type AgentId } from '../../shared/agents';
import type { LedgerDay, LedgerReport, LedgerRow, TokenTotals, ViewState } from '../../shared/domain';
import { formatTokens, formatUsd } from '../../shared/format';
import { call, useLoad } from '../lib/api';
import { Empty, Segmented } from '../ui/kit';

type Metric = 'costUsd' | 'total';
const show = (metric: Metric, n: number) => (metric === 'costUsd' ? formatUsd(n) : formatTokens(n));
const RANGES = [
  { value: 7, label: '7 天' },
  { value: 30, label: '30 天' },
  { value: 90, label: '90 天' }
];

export function LedgerView({ state }: { state: ViewState }) {
  const [days, setDays] = useState(30);
  const [metric, setMetric] = useState<Metric>('costUsd');
  const stamp = AGENT_IDS.map(id => state.agents[id].today.total).join();
  const { value: r } = useLoad(() => call('ledger.report', { days }), [days, stamp]);
  if (!r) return null;
  const used = AGENT_IDS.filter(id => r.daily.some(d => (d.byAgent[id]?.total ?? 0) > 0 || (d.byAgent[id]?.costUsd ?? 0) > 0));
  const input = r.totals.input + r.totals.cached;
  return (
    <div className="page">
      <header className="page-head">
        <h1>账本</h1>
        <Segmented label="时间范围" value={days} options={RANGES} onChange={v => setDays(v)} />
        <Segmented
          label="单位"
          value={metric}
          options={[
            { value: 'costUsd', label: '费用' },
            { value: 'total', label: 'Token' }
          ]}
          onChange={v => setMetric(v)}
        />
      </header>
      {used.length === 0 ? (
        <Empty title="这段时间没有用量">用量来自 Claude Code、Codex 和 Antigravity 写在本机的日志，用过之后会自动出现。</Empty>
      ) : (
        <>
          <div className="figures">
            <Figure big={show(metric, r.totals[metric])} label={`最近 ${days} 天`} note={compare(r, metric)} />
            <Figure big={show(metric, r.totals[metric] / days)} label="平均每天" />
            <Figure
              big={input > 0 ? `${Math.round((r.totals.cached / input) * 100)}%` : '—'}
              label="输入命中缓存"
              note="只按一成左右计价"
            />
            <Figure big={metric === 'costUsd' ? formatTokens(r.totals.total) : formatUsd(r.totals.costUsd)} label={metric === 'costUsd' ? 'Token 总量' : '折算费用'} />
          </div>
          <section>
            <header className="section-head">
              <h2>每天</h2>
              {used.length > 1 && (
                <ul className="legend">
                  {used.map(id => (
                    <li key={id}>
                      <i style={{ background: AGENTS[id].color }} /> {AGENTS[id].name}
                    </li>
                  ))}
                </ul>
              )}
            </header>
            <DailyBars days={r.daily} agents={used} metric={metric} />
          </section>
          <div className="columns">
            <Breakdown title="按项目" rows={r.byProject} metric={metric} />
            <Breakdown title="按模型" rows={r.byModel} metric={metric} />
          </div>
          <section>
            <header className="section-head">
              <h2>什么时候在用</h2>
              <span className="muted">颜色越深，Token 越多</span>
            </header>
            <Rhythm grid={r.rhythm} />
          </section>
          <p className="muted footnote">费用按各家公开的 API 单价折算，用来比较轻重，不是账单。订阅用户实际不按量付费。</p>
        </>
      )}
    </div>
  );
}

function compare(r: LedgerReport, metric: Metric): string | undefined {
  const before = r.previousTotals[metric];
  // Without a full earlier period the comparison would only show when recording began.
  if (before <= 0 || (r.firstRecordMs ?? Infinity) > Date.now() - r.days * 2 * 86_400_000 + 86_400_000) return undefined;
  const change = (r.totals[metric] - before) / before;
  return Math.abs(change) < 0.03 ? '和上一期差不多' : `比上一期${change > 0 ? '多' : '少'} ${Math.round(Math.abs(change) * 100)}%`;
}

function Figure({ big, label, note }: { big: string; label: string; note?: string }) {
  return (
    <div className="figure">
      <span>{label}</span>
      <strong>{big}</strong>
      {note && <small>{note}</small>}
    </div>
  );
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(m => m * p >= v) ?? 10) * p;
}

const CHART_H = 180;

function DailyBars({ days, agents, metric }: { days: LedgerDay[]; agents: AgentId[]; metric: Metric }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(200, e.contentRect.width)));
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, []);

  const left = 52;
  const of = (d: LedgerDay, id: AgentId) => d.byAgent[id]?.[metric] ?? 0;
  const totals = days.map(d => agents.reduce((n, id) => n + of(d, id), 0));
  const max = niceMax(Math.max(...totals));
  const slot = (width - left) / days.length;
  const bar = Math.min(28, Math.max(2, slot * 0.68));
  const h = (v: number) => (v / max) * (CHART_H - 8);
  const every = Math.ceil(days.length / Math.max(1, Math.floor((width - left) / 58)));

  return (
    <div className="daily" ref={box} onPointerLeave={() => setHover(null)}>
      <svg width={width} height={CHART_H + 22} role="img" aria-label={`每天的${metric === 'costUsd' ? '费用' : 'Token'}，最高 ${show(metric, Math.max(...totals))}`}>
        {[0, 0.5, 1].map(f => (
          <g key={f}>
            <line x1={left} x2={width} y1={CHART_H - h(max * f)} y2={CHART_H - h(max * f)} className={f === 0 ? 'axis-base' : 'axis-grid'} />
            <text x={left - 8} y={CHART_H - h(max * f) + 4} textAnchor="end">
              {f === 0 ? '0' : show(metric, max * f)}
            </text>
          </g>
        ))}
        {days.map((d, i) => {
          const cx = left + slot * (i + 0.5);
          let y = CHART_H;
          const parts = agents.map(id => ({ id, height: h(of(d, id)) })).filter(p => p.height > 0.4);
          return (
            <g key={d.date} opacity={hover === null || hover === i ? 1 : 0.45}>
              {parts.map((p, n) => {
                const top = n === parts.length - 1;
                const height = Math.max(1, p.height - (top ? 0 : 2)); // 2px of surface between segments
                y -= p.height;
                const yy = y + (top ? 0 : 2);
                const r = top ? Math.min(4, bar / 2, height) : 0;
                return (
                  <path
                    key={p.id}
                    fill={AGENTS[p.id].color}
                    d={`M${cx - bar / 2} ${yy + height}V${yy + r}q0 ${-r} ${r} ${-r}H${cx + bar / 2 - r}q${r} 0 ${r} ${r}V${yy + height}Z`}
                  />
                );
              })}
              {(days.length - 1 - i) % every === 0 && (
                <text x={cx} y={CHART_H + 17} textAnchor="middle">
                  {Number(d.date.slice(5, 7))}/{Number(d.date.slice(8))}
                </text>
              )}
              <rect x={left + slot * i} y="0" width={slot} height={CHART_H} fill="transparent" onPointerEnter={() => setHover(i)} />
            </g>
          );
        })}
      </svg>
      {hover !== null && (
        <div className="tip" style={hover > days.length / 2 ? { right: width - left - slot * hover + 8 } : { left: left + slot * (hover + 1) + 8 }}>
          <strong>
            {days[hover].date.slice(5).replace('-', '/')} · {show(metric, totals[hover])}
          </strong>
          {agents.map(id => (
            <div key={id}>
              <i style={{ background: AGENTS[id].color }} />
              <span>{AGENTS[id].name}</span>
              <b>{show(metric, of(days[hover], id))}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Breakdown({ title, rows, metric }: { title: string; rows: LedgerRow[]; metric: Metric }) {
  const sorted = [...rows].sort((a, b) => b[metric] - a[metric]).slice(0, 8);
  const max = Math.max(...sorted.map(r => r[metric]), 1e-9);
  return (
    <section>
      <header className="section-head">
        <h2>{title}</h2>
      </header>
      <table className="breakdown">
        <tbody>
          {sorted.map(r => (
            <tr key={r.key} title={`${r.key || r.label}\n${tokensDetail(r)}`}>
              <th scope="row">{r.label}</th>
              <td className="bar-cell">
                <i style={{ width: `${Math.max(1, (r[metric] / max) * 100)}%`, background: r.agent ? AGENTS[r.agent].color : undefined }} />
              </td>
              <td className="num">{show(metric, r[metric])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

const tokensDetail = (t: TokenTotals) => `输入 ${formatTokens(t.input)} · 缓存 ${formatTokens(t.cached)} · 输出 ${formatTokens(t.output)} · ${formatUsd(t.costUsd)}`;

function Rhythm({ grid }: { grid: number[][] }) {
  const max = Math.max(...grid.flat(), 1);
  return (
    <div className="rhythm" role="table" aria-label="一周里每个小时的用量">
      {grid.map((row, d) => (
        <div key={d} role="row">
          <span role="rowheader">周{'一二三四五六日'[d]}</span>
          {row.map((v, h) => (
            <i
              key={h}
              role="cell"
              title={`周${'一二三四五六日'[d]} ${h}:00–${h + 1}:00　${formatTokens(v)} Token`}
              style={{ '--heat': v > 0 ? `${Math.round(10 + 82 * Math.sqrt(v / max))}%` : '0%' } as React.CSSProperties}
            />
          ))}
        </div>
      ))}
      <div className="rhythm-axis" aria-hidden="true">
        <span />
        {Array.from({ length: 24 }, (_, h) => (
          <span key={h}>{h % 6 === 0 ? `${h}:00` : ''}</span>
        ))}
      </div>
    </div>
  );
}
