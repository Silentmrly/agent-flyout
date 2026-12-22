import { describe, expect, it } from 'vitest';
import type { AgentId } from '../src/shared/agents';
import type { QuotaWindow } from '../src/shared/domain';
import { estimateBurnRate, forecastAgent, projectHorizon, recommend, type QuotaSample } from '../src/shared/forecast';
import { HOUR, win } from './helpers';

const now = Date.UTC(2026, 0, 14, 12);
const steady = (from: number, to: number, hours: number): QuotaSample[] =>
  Array.from({ length: 13 }, (_, i) => ({ atMs: now - hours * HOUR * (1 - i / 12), remaining: from + ((to - from) * i) / 12 }));
const forecast = (windows: QuotaWindow[], samples: Record<string, QuotaSample[]> = {}) =>
  forecastAgent(windows, id => samples[id] ?? [], now);

describe('burn rate', () => {
  it('measures from samples when they span enough time', () => {
    const r = estimateBurnRate(win(60, { resetsAtMs: now + 2 * HOUR }), steady(80, 60, 1), now);
    expect(r.basis).toBe('recent');
    expect(r.ratePerHour).toBeCloseTo(20);
  });

  it('ignores everything before a refill', () => {
    const samples = [
      { atMs: now - 1.4 * HOUR, remaining: 3 },
      { atMs: now - 1 * HOUR, remaining: 100 },
      { atMs: now - 0.5 * HOUR, remaining: 95 }
    ];
    expect(estimateBurnRate(win(90), samples, now).ratePerHour).toBeCloseTo(10);
  });

  it('falls back to the average of the current cycle, and to nothing without a reset time', () => {
    const r = estimateBurnRate(win(40, { resetsAtMs: now + 2 * HOUR }), [], now);
    expect(r).toEqual({ ratePerHour: 20, basis: 'cycle' });
    expect(estimateBurnRate(win(40), [], now).ratePerHour).toBeNull();
  });
});

describe('agent forecast', () => {
  it('says when it runs dry before the reset', () => {
    const f = forecast([win(40, { resetsAtMs: now + 4 * HOUR })], { w: steady(60, 40, 1) });
    expect(f.verdict).toBe('runs_out');
    expect(f.runwayMs! / HOUR).toBeCloseTo(2);
  });

  it('is safe when the reset comes first', () => {
    const f = forecast([win(80, { resetsAtMs: now + HOUR })], { w: steady(90, 80, 1) });
    expect(f.verdict).toBe('safe');
    expect(f.runwayMs).toBeNull();
  });

  it('lets a full short window not hide an empty long one', () => {
    const f = forecast([
      win(100, { id: 'short' }),
      win(0, { id: 'long', windowMinutes: 10080, resetsAtMs: now + 20 * HOUR })
    ]);
    expect(f.verdict).toBe('empty');
    expect(f.blockedUntilMs).toBe(now + 20 * HOUR);
  });

  it('keeps independent pools apart and ignores advisory limits', () => {
    const f = forecast([
      win(0, { id: 'a', pool: 'Gemini', resetsAtMs: now + HOUR }),
      win(70, { id: 'b', pool: 'Other' }),
      win(1, { id: 'c', advisory: true })
    ]);
    expect(f.pools.map(p => [p.pool, p.blockedUntilMs !== null])).toEqual([
      ['Gemini', true],
      ['Other', false]
    ]);
    expect(f.pools.flatMap(p => p.windows).some(w => w.windowId === 'c')).toBe(false);
  });
});

describe('horizon', () => {
  it('runs dry, then refills, then runs dry again', () => {
    const f = forecast([win(20, { resetsAtMs: now + 2 * HOUR })], { w: steady(40, 20, 1) });
    const h = projectHorizon(f.pools[0], now, 12 * HOUR);
    expect(h.segments.slice(0, 3).map(s => s.state)).toEqual(['run', 'dry', 'run']);
    expect(h.segments[0].toMs).toBeCloseTo(now + HOUR, -4);
    expect(h.segments[1].toMs).toBe(now + 2 * HOUR);
    expect(h.refills.map(r => r.atMs)).toEqual([now + 2 * HOUR, now + 7 * HOUR]);
    expect(h.segments.at(-1)!.toMs).toBe(now + 12 * HOUR);
  });

  it('traces the level for drawing: down to zero, flat while dry, a jump at the refill', () => {
    const f = forecast([win(20, { resetsAtMs: now + 2 * HOUR })], { w: steady(40, 20, 1) });
    const { levels } = projectHorizon(f.pools[0], now, 4 * HOUR);
    const at = (ms: number) => levels.filter(l => Math.abs(l.atMs - ms) < 1000).map(l => Math.round(l.level));
    expect(levels[0]).toEqual({ atMs: now, level: 20 });
    expect(at(now + HOUR)).toContain(0);
    expect(at(now + 2 * HOUR)).toEqual([0, 100]);
    expect(levels.at(-1)!.atMs).toBe(now + 4 * HOUR);
    expect(levels.every((l, i) => i === 0 || l.atMs >= levels[i - 1].atMs)).toBe(true);
  });

  it('covers the whole range even without any data about pace', () => {
    const h = projectHorizon(forecast([win(50)]).pools[0], now, 6 * HOUR);
    expect(h.segments).toEqual([{ fromMs: now, toMs: now + 6 * HOUR, state: 'run' }]);
  });
});

describe('recommendation', () => {
  const agent = (id: AgentId, windows: QuotaWindow[], over = {}) => ({
    agent: id,
    enabled: true,
    source: 'official' as const,
    activity: 'idle' as const,
    forecast: forecast(windows),
    ...over
  });

  it('never picks an exhausted agent and explains why', () => {
    const r = recommend(
      {
        claude: agent('claude', [win(0, { resetsAtMs: now + HOUR })]),
        codex: agent('codex', [win(30)]),
        antigravity: agent('antigravity', [win(90)], { enabled: false }),
        dsh: agent('dsh', [])
      },
      now
    );
    expect(r.best).toBe('codex');
    expect(r.ranked.map(x => [x.agent, x.available])).toEqual([
      ['codex', true],
      ['claude', false]
    ]);
    expect(r.ranked[1].reason).toContain('用尽');
  });

  it('ranks an agent with half of its models exhausted below one that is fully available', () => {
    const r = recommend(
      {
        claude: agent('claude', [], { enabled: false }),
        codex: agent('codex', [win(60)]),
        antigravity: agent('antigravity', [win(0, { id: 'a', pool: 'Gemini', resetsAtMs: now + HOUR }), win(95, { id: 'b', pool: 'Other' })]),
        dsh: agent('dsh', [])
      },
      now
    );
    expect(r.best).toBe('codex');
    expect(r.ranked[1]).toMatchObject({ agent: 'antigravity', available: true });
  });

  it('prefers weekly quota that is about to be refilled over the same quota that is not', () => {
    const week = (resetInHours: number) => [win(60, { windowMinutes: 10080, resetsAtMs: now + resetInHours * HOUR })];
    const r = recommend(
      {
        claude: agent('claude', week(150)),
        codex: agent('codex', week(10)),
        antigravity: agent('antigravity', week(160)),
        dsh: agent('dsh', [])
      },
      now
    );
    expect(r.best).toBe('codex');
    expect(r.ranked[0].reason).toContain('不用就浪费了');
  });

  it('has no answer when everything is empty', () => {
    const dry = [win(0, { resetsAtMs: now + HOUR })];
    const all = { claude: agent('claude', dry), codex: agent('codex', dry), antigravity: agent('antigravity', dry), dsh: agent('dsh', []) };
    expect(recommend(all, now).best).toBeNull();
  });
});
