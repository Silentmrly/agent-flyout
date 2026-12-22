/**
 * The core idea of the app: a percentage says how full the tank is, not how long you can drive.
 * Everything here is pure so it can run in the main process, the renderer and tests alike.
 */
import { AGENTS, WORKER_IDS, type AgentId, type WorkerId } from './agents';
import type { ActivityState, AgentSnapshot, QuotaWindow } from './domain';
import { formatClock, formatDuration } from './format';
import { DAY, HOUR, MINUTE } from './time';

export interface QuotaSample {
  atMs: number;
  remaining: number;
}

export type Verdict =
  | 'empty' // nothing left right now
  | 'runs_out' // at this pace it empties before it refills
  | 'tight' // survives until the refill, but only just
  | 'safe'
  | 'idle' // not being consumed
  | 'unknown';

export interface WindowForecast {
  windowId: string;
  label: string;
  pool: string | null;
  remaining: number;
  /** Percentage points consumed per hour. null = not enough evidence. */
  ratePerHour: number | null;
  /** recent = measured from samples; cycle = averaged over the current cycle. */
  basis: 'recent' | 'cycle' | null;
  emptyAtMs: number | null;
  resetsAtMs: number | null;
  periodMs: number | null;
  verdict: Verdict;
}

export interface PoolForecast {
  pool: string | null;
  /** The window that stops you first. */
  binding: WindowForecast;
  windows: WindowForecast[];
  /** Working time left at the current pace; null = nothing will run dry before it refills. */
  runwayMs: number | null;
  /** Set while the pool is empty: when work can continue. */
  blockedUntilMs: number | null;
}

export interface AgentForecast {
  pools: PoolForecast[];
  /** The tightest pool: what the headline and the strip talk about. */
  binding: WindowForecast | null;
  runwayMs: number | null;
  blockedUntilMs: number | null;
  verdict: Verdict;
}

export const EMPTY_FORECAST: AgentForecast = {
  pools: [],
  binding: null,
  runwayMs: null,
  blockedUntilMs: null,
  verdict: 'unknown'
};

const EMPTY_BELOW = 0.5;
const IDLE_BELOW = 0.02;
const TIGHT_BELOW = 15;

function lookbackMs(windowMinutes: number | null): number {
  if (windowMinutes === null) return 7 * DAY;
  return windowMinutes <= 720 ? 90 * MINUTE : DAY;
}

/**
 * Consumption in percentage points per hour. Uses measured samples when they span enough time,
 * otherwise the average since this cycle began. Samples before a refill are never mixed in.
 */
export function estimateBurnRate(
  win: Pick<QuotaWindow, 'windowMinutes' | 'remainingPercent' | 'resetsAtMs'>,
  samples: QuotaSample[],
  nowMs: number
): { ratePerHour: number | null; basis: 'recent' | 'cycle' | null } {
  const horizon = nowMs - lookbackMs(win.windowMinutes);
  let next = win.remainingPercent;
  let oldest: QuotaSample | null = null;
  const sorted = samples.filter(s => s.atMs <= nowMs).sort((a, b) => b.atMs - a.atMs);
  for (const s of sorted) {
    // Going back in time, remaining may only grow. A dip means a refill happened in between.
    if (s.remaining < next - 1.5) break;
    if (s.atMs < horizon) {
      // Interpolate at the lookback edge so one old sample can't stretch the average over a quiet night.
      if (oldest && oldest.atMs > horizon) {
        const t = (oldest.atMs - horizon) / (oldest.atMs - s.atMs);
        oldest = { atMs: horizon, remaining: oldest.remaining + (s.remaining - oldest.remaining) * t };
      }
      break;
    }
    oldest = s;
    next = Math.max(next, s.remaining);
  }

  const minSpan = win.windowMinutes !== null && win.windowMinutes <= 720 ? 10 * MINUTE : 3 * HOUR;
  if (oldest && nowMs - oldest.atMs >= minSpan) {
    const used = Math.max(0, oldest.remaining - win.remainingPercent);
    return { ratePerHour: used / ((nowMs - oldest.atMs) / HOUR), basis: 'recent' };
  }

  if (win.windowMinutes !== null && win.resetsAtMs !== null) {
    const elapsed = win.windowMinutes * MINUTE - (win.resetsAtMs - nowMs);
    if (elapsed >= 10 * MINUTE && elapsed <= win.windowMinutes * MINUTE) {
      return { ratePerHour: (100 - win.remainingPercent) / (elapsed / HOUR), basis: 'cycle' };
    }
  }
  return { ratePerHour: null, basis: null };
}

export function forecastWindow(win: QuotaWindow, samples: QuotaSample[], nowMs: number): WindowForecast {
  const { ratePerHour, basis } = estimateBurnRate(win, samples, nowMs);
  const remaining = win.remainingPercent;
  const base = {
    windowId: win.id,
    label: win.label,
    pool: win.pool ?? null,
    remaining,
    ratePerHour,
    basis,
    resetsAtMs: win.resetsAtMs,
    periodMs: win.windowMinutes === null ? null : win.windowMinutes * MINUTE
  };
  if (remaining <= EMPTY_BELOW) return { ...base, emptyAtMs: nowMs, verdict: 'empty' };
  if (ratePerHour === null) return { ...base, emptyAtMs: null, verdict: 'unknown' };
  if (ratePerHour < IDLE_BELOW) return { ...base, emptyAtMs: null, verdict: 'idle' };

  const emptyAtMs = nowMs + (remaining / ratePerHour) * HOUR;
  if (win.resetsAtMs === null) {
    const left = emptyAtMs - nowMs;
    return { ...base, emptyAtMs, verdict: left < DAY ? 'runs_out' : left < 4 * DAY ? 'tight' : 'safe' };
  }
  if (emptyAtMs < win.resetsAtMs) return { ...base, emptyAtMs, verdict: 'runs_out' };
  const atReset = remaining - ratePerHour * ((win.resetsAtMs - nowMs) / HOUR);
  return { ...base, emptyAtMs, verdict: atReset < TIGHT_BELOW ? 'tight' : 'safe' };
}

const SEVERITY: Record<Verdict, number> = { empty: 5, runs_out: 4, tight: 3, safe: 2, idle: 1, unknown: 0 };

function moreBinding(a: WindowForecast, b: WindowForecast): WindowForecast {
  if (SEVERITY[a.verdict] !== SEVERITY[b.verdict] && Math.max(SEVERITY[a.verdict], SEVERITY[b.verdict]) >= 3) {
    return SEVERITY[a.verdict] > SEVERITY[b.verdict] ? a : b;
  }
  if (a.verdict === 'runs_out' && b.verdict === 'runs_out') return a.emptyAtMs! <= b.emptyAtMs! ? a : b;
  if (a.verdict === 'empty' && b.verdict === 'empty') {
    return (a.resetsAtMs ?? Infinity) >= (b.resetsAtMs ?? Infinity) ? a : b;
  }
  return a.remaining <= b.remaining ? a : b;
}

function forecastPool(pool: string | null, windows: WindowForecast[], nowMs: number): PoolForecast {
  const empties = windows.filter(w => w.verdict === 'empty');
  const drying = windows.filter(w => w.verdict === 'runs_out').map(w => w.emptyAtMs! - nowMs);
  return {
    pool,
    binding: windows.reduce(moreBinding),
    windows,
    runwayMs: drying.length && !empties.length ? Math.max(0, Math.min(...drying)) : null,
    blockedUntilMs: empties.length ? Math.max(...empties.map(w => w.resetsAtMs ?? Infinity)) : null
  };
}

export function forecastAgent(
  windows: QuotaWindow[],
  samplesOf: (windowId: string) => QuotaSample[],
  nowMs: number
): AgentForecast {
  const usable = windows.filter(w => !w.advisory && Number.isFinite(w.remainingPercent));
  if (usable.length === 0) return EMPTY_FORECAST;
  const all = usable.map(w => forecastWindow(w, samplesOf(w.id), nowMs));
  const shared = all.filter(w => w.pool === null);
  const names = Array.from(new Set(all.map(w => w.pool).filter((p): p is string => p !== null)));
  const pools = (names.length ? names : [null]).map(name =>
    forecastPool(name, name === null ? shared : [...shared, ...all.filter(w => w.pool === name)], nowMs)
  );
  const tightest = pools.reduce((a, b) => (moreBinding(a.binding, b.binding) === a.binding ? a : b));
  return {
    pools,
    binding: tightest.binding,
    runwayMs: tightest.runwayMs,
    blockedUntilMs: tightest.blockedUntilMs,
    verdict: tightest.binding.verdict
  };
}

/* ---------------------------------------------------------------- horizon */

export interface HorizonSegment {
  fromMs: number;
  toMs: number;
  state: 'run' | 'dry';
}

export interface Horizon {
  segments: HorizonSegment[];
  /** Level (0–100) of the tightest window over time. A refill is two points at the same moment. */
  levels: Array<{ atMs: number; level: number }>;
  refills: Array<{ atMs: number; label: string }>;
}

/**
 * Plays the current pace forward and returns when the pool can and cannot be used.
 * Consumption stops while dry, and each window refills to 100% on its own cycle.
 */
export function projectHorizon(pool: PoolForecast, nowMs: number, spanMs: number): Horizon {
  const end = nowMs + spanMs;
  const sim = pool.windows.map(w => ({
    left: w.verdict === 'empty' ? 0 : w.remaining,
    rate: w.ratePerHour ?? 0,
    resetAt: w.resetsAtMs !== null && w.resetsAtMs > nowMs ? w.resetsAtMs : null,
    period: w.periodMs,
    label: w.label
  }));
  const segments: HorizonSegment[] = [];
  const refills: Horizon['refills'] = [];
  const level = () => Math.min(...sim.map(w => w.left));
  const levels: Horizon['levels'] = [{ atMs: nowMs, level: level() }];
  let t = nowMs;

  for (let guard = 0; t < end && guard < 500; guard++) {
    const dry = sim.some(w => w.left <= 0);
    let next = end;
    for (const w of sim) {
      if (w.resetAt !== null) next = Math.min(next, w.resetAt);
      if (!dry && w.rate > IDLE_BELOW) next = Math.min(next, t + (w.left / w.rate) * HOUR);
    }
    next = Math.max(next, t + 1000);
    const to = Math.min(next, end);
    const last = segments[segments.length - 1];
    const state = dry ? 'dry' : 'run';
    if (last && last.state === state) last.toMs = to;
    else segments.push({ fromMs: t, toMs: to, state });

    // Which window is the tightest can change halfway, so trace the curve instead of joining its ends.
    if (!dry && sim.length > 1) {
      for (let i = 1; i < 8; i++) {
        const hours = ((to - t) * (i / 8)) / HOUR;
        levels.push({ atMs: t + (to - t) * (i / 8), level: Math.max(0, Math.min(...sim.map(w => w.left - w.rate * hours))) });
      }
    }
    for (const w of sim) {
      if (!dry) w.left = Math.max(0, w.left - w.rate * ((to - t) / HOUR));
      if (w.left < 1e-6) w.left = 0;
    }
    levels.push({ atMs: to, level: level() });
    for (const w of sim) {
      if (w.resetAt !== null && w.resetAt <= to) {
        if (w.resetAt < end) refills.push({ atMs: w.resetAt, label: w.label });
        w.left = 100;
        w.resetAt = w.period ? w.resetAt + w.period : null;
      }
    }
    if (level() !== levels[levels.length - 1].level) levels.push({ atMs: to, level: level() });
    t = to;
  }
  return { segments, levels, refills };
}

/* ---------------------------------------------------------------- wording */

/** One short sentence a person can act on. */
export function describeForecast(f: AgentForecast, nowMs: number): string {
  const b = f.binding;
  if (!b) return '没有额度数据';
  switch (b.verdict) {
    case 'empty':
      return f.blockedUntilMs && Number.isFinite(f.blockedUntilMs)
        ? `已用尽，${formatClock(f.blockedUntilMs, nowMs)} 恢复`
        : '已用尽';
    case 'runs_out':
      return b.resetsAtMs
        ? `${formatClock(b.emptyAtMs!, nowMs)} 见底，比重置早 ${formatDuration(b.resetsAtMs - b.emptyAtMs!)}`
        : `约 ${formatDuration(b.emptyAtMs! - nowMs)}后用完`;
    case 'tight':
      return b.resetsAtMs
        ? `勉强够到 ${formatClock(b.resetsAtMs, nowMs)} 重置`
        : `约 ${formatDuration(b.emptyAtMs! - nowMs)}后用完`;
    case 'safe':
      return b.resetsAtMs ? `够用到 ${formatClock(b.resetsAtMs, nowMs)} 重置` : `约 ${formatDuration(b.emptyAtMs! - nowMs)}后用完`;
    case 'idle':
      return '近期没有消耗';
    default:
      return b.resetsAtMs ? `${formatClock(b.resetsAtMs, nowMs)} 重置` : '正在积累数据';
  }
}

/* --------------------------------------------------------- recommendation */

export interface RankedAgent {
  agent: WorkerId;
  score: number;
  available: boolean;
  reason: string;
}

export interface Recommendation {
  best: WorkerId | null;
  ranked: RankedAgent[];
}

function scoreAgent(
  snap: Pick<AgentSnapshot, 'agent' | 'forecast' | 'source'>,
  activity: ActivityState,
  nowMs: number
): RankedAgent {
  const agent = snap.agent as WorkerId;
  const { pools } = snap.forecast;
  if (pools.length === 0) {
    return { agent, score: 0.1, available: true, reason: '读不到额度，只能作备选' };
  }

  const open = pools.filter(p => p.blockedUntilMs === null);
  if (open.length === 0) {
    const back = Math.min(...pools.map(p => p.blockedUntilMs ?? Infinity));
    return {
      agent,
      score: 0,
      available: false,
      reason: Number.isFinite(back) ? `额度用尽，${formatClock(back, nowMs)} 恢复` : '额度用尽'
    };
  }

  let best = { score: -1, reason: '' };
  for (const p of open) {
    const left = Math.min(...p.windows.map(w => w.remaining));
    const runway = p.runwayMs === null ? 1 : Math.min(1, p.runwayMs / (5 * HOUR));
    let score = 0.45 * (left / 100) + 0.35 * runway;
    let reason =
      p.runwayMs === null
        ? `剩 ${Math.round(left)}%${p.binding.verdict === 'unknown' ? '' : '，按现在的速度不会见底'}`
        : `按现在的速度还能跑 ${formatDuration(p.runwayMs)}`;

    // Quota that is about to refill is free: whatever is unused at the reset is lost.
    for (const w of p.windows) {
      if (w.resetsAtMs === null || w.periodMs === null || w.periodMs < DAY) continue;
      const progress = 1 - (w.resetsAtMs - nowMs) / w.periodMs;
      if (progress <= 0) continue;
      const spare = (w.remaining / 100) * Math.min(1, progress);
      score += 0.25 * spare;
      if (progress > 0.8 && w.remaining > 40 && left > 25) {
        reason = `${formatClock(w.resetsAtMs, nowMs)} 就重置，还剩 ${Math.round(w.remaining)}%，不用就浪费了`;
      }
    }
    if (score > best.score) best = { score, reason: p.pool && pools.length > 1 ? `${p.pool}：${reason}` : reason };
  }

  let score = best.score;
  // Half of its models are out of reach, and nobody can say which one a task will need.
  if (open.length < pools.length) score -= 0.4;
  if (activity === 'running') score -= 0.12;
  if (activity === 'waiting') score -= 0.08;
  if (snap.source === 'estimate') score -= 0.05;
  return { agent, score: Math.max(0.05, score), available: true, reason: best.reason };
}

/** Ranks who should get the next task. Pure: same inputs, same answer. */
export function recommend(
  agents: Record<AgentId, Pick<AgentSnapshot, 'agent' | 'enabled' | 'forecast' | 'source' | 'activity'>>,
  nowMs: number,
  exclude: WorkerId[] = []
): Recommendation {
  const ranked = WORKER_IDS.filter(id => agents[id].enabled && !exclude.includes(id))
    .map(id => scoreAgent(agents[id], agents[id].activity, nowMs))
    .sort((a, b) => Number(b.available) - Number(a.available) || b.score - a.score);
  return { best: ranked.find(r => r.available)?.agent ?? null, ranked };
}

export function agentName(id: AgentId): string {
  return AGENTS[id].name;
}
