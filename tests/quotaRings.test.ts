import { describe, expect, it } from 'vitest';
import { inferBucketWindowMinutes } from '../src/main/collectors/antigravity';
import { resolveQuotaRings } from '../src/shared/quotaRings';
import type { QuotaWindow } from '../src/shared/types';

function makeWin(partial: Partial<QuotaWindow> & Pick<QuotaWindow, 'id' | 'label' | 'remainingPercent'>): QuotaWindow {
  return {
    windowMinutes: null,
    usedPercent: Math.round((100 - partial.remainingPercent) * 10) / 10,
    resetsAtMs: null,
    source: 'official',
    ...partial
  };
}

describe('resolveQuotaRings & antigravity bucket inference', () => {
  it('resolves Claude 5h + 7d windows into outer 5h and inner weekly rings', () => {
    const res = resolveQuotaRings([
      makeWin({ id: 'claude-5h', label: '5h额度', windowMinutes: 300, remainingPercent: 37 }),
      makeWin({ id: 'claude-7d', label: '7天额度', windowMinutes: 10080, remainingPercent: 49 })
    ]);
    expect(res.mode).toBe('dual');
    if (res.mode === 'dual') {
      expect(res.outer.id).toBe('claude-5h');
      expect(res.outer.remainingPercent).toBe(37);
      expect(res.inner.id).toBe('claude-7d');
      expect(res.inner.remainingPercent).toBe(49);
    }
  });

  it('falls back to a single ring when Codex only has a 7-day weekly window', () => {
    const res = resolveQuotaRings([
      makeWin({ id: 'codex-primary-10080', label: '7天额度', windowMinutes: 10080, remainingPercent: 89 })
    ]);
    expect(res.mode).toBe('single');
    if (res.mode === 'single') {
      expect(res.kind).toBe('weekly');
      expect(res.single.remainingPercent).toBe(89);
    }
  });

  it('resolves Codex dual rings when both 5h and 7d windows are returned', () => {
    const res = resolveQuotaRings([
      makeWin({ id: 'codex-primary-300', label: '5h额度', windowMinutes: 300, remainingPercent: 72 }),
      makeWin({ id: 'codex-secondary-10080', label: '7天额度', windowMinutes: 10080, remainingPercent: 89 })
    ]);
    expect(res.mode).toBe('dual');
    if (res.mode === 'dual') {
      expect(res.outer.remainingPercent).toBe(72);
      expect(res.inner.remainingPercent).toBe(89);
    }
  });

  it('picks bottleneck across Antigravity multi-pool 5h and weekly buckets', () => {
    const res = resolveQuotaRings([
      makeWin({
        id: 'agy-0-gemini-5h',
        label: 'Gemini Models (5h)',
        windowMinutes: inferBucketWindowMinutes('gemini-5h'),
        remainingPercent: 23.9
      }),
      makeWin({
        id: 'agy-1-3p-5h',
        label: 'Claude and GPT models (5h)',
        windowMinutes: inferBucketWindowMinutes('3p-5h'),
        remainingPercent: 100
      }),
      makeWin({
        id: 'agy-1-3p-weekly',
        label: 'Claude and GPT models (7天)',
        windowMinutes: inferBucketWindowMinutes('3p-weekly'),
        remainingPercent: 50
      }),
      makeWin({
        id: 'agy-0-gemini-weekly',
        label: 'Gemini Models (7天)',
        windowMinutes: inferBucketWindowMinutes('gemini-weekly'),
        remainingPercent: 66.8
      })
    ]);

    expect(res.mode).toBe('dual');
    if (res.mode === 'dual') {
      expect(res.outer.id).toBe('agy-0-gemini-5h');
      expect(res.outer.remainingPercent).toBe(23.9);
      expect(res.inner.id).toBe('agy-1-3p-weekly');
      expect(res.inner.remainingPercent).toBe(50);
    }
  });

  it('renders single ring for DSH balance and none for empty windows', () => {
    const dsh = resolveQuotaRings([
      makeWin({ id: 'dsh-balance', label: '余额 ¥13.15', windowMinutes: null, remainingPercent: 26.3 })
    ]);
    expect(dsh.mode).toBe('single');
    if (dsh.mode === 'single') {
      expect(dsh.kind).toBe('other');
      expect(dsh.single.remainingPercent).toBe(26.3);
    }

    expect(resolveQuotaRings([])).toEqual({ mode: 'none' });
  });

  it('infers Antigravity bucket window durations correctly', () => {
    expect(inferBucketWindowMinutes('gemini-5h')).toBe(300);
    expect(inferBucketWindowMinutes('FIVE_HOUR')).toBe(300);
    expect(inferBucketWindowMinutes('3p-weekly')).toBe(10080);
    expect(inferBucketWindowMinutes('7_DAY')).toBe(10080);
    expect(inferBucketWindowMinutes('24h')).toBe(1440);
    expect(inferBucketWindowMinutes('custom-pool')).toBeNull();
  });
});
