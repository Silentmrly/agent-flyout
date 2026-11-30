import { describe, expect, it } from 'vitest';
import { computeBottleneckPercent } from '../src/shared/pricing';
import { normalizeCodexRateLimits } from '../src/main/collectors/codex';
import { parseAntigravityQuotaGroups } from '../src/main/collectors/antigravity';
import { collectClaudeSnapshot } from '../src/main/collectors/claude';
import { collectDshSnapshot } from '../src/main/collectors/dsh';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('Bottleneck Quota & Collector Normalization', () => {
  it('handles Codex Plus single 10080-minute weekly window accurately', () => {
    const res = normalizeCodexRateLimits(
      {
        primary: { used_percent: 11.0, window_minutes: 10080, resets_at: 1796467306 },
        secondary: null,
        plan_type: 'plus'
      },
      'local_estimate'
    );
    expect(res.planLabel).toBe('Codex plus');
    expect(res.windows).toHaveLength(1);
    expect(res.windows[0].remainingPercent).toBe(89);
    expect(res.windows[0].label).toBe('7天额度');
    expect(computeBottleneckPercent(res.windows)).toBe(89);
  });

  it('picks minimum pool remaining percent for Antigravity bottleneck ring', () => {
    const parsed = parseAntigravityQuotaGroups(
      {
        groups: [
          {
            groupId: 'gemini_main',
            displayName: 'Gemini Main',
            buckets: [{ bucketId: '5h', window: '5h', remainingFraction: 0.82 }]
          },
          {
            groupId: '3p_pool',
            displayName: 'Claude/3P Pool',
            buckets: [{ bucketId: 'weekly', window: '7d', remainingFraction: 0.24 }]
          }
        ]
      },
      null
    );
    expect(parsed.windows).toHaveLength(2);
    expect(computeBottleneckPercent(parsed.windows)).toBe(24);
  });

  it('picks tighter window between Claude 5h and 7d budgets', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-claude-'));
    const projDir = path.join(tmp, '.claude', 'projects', 'C--demo');
    fs.mkdirSync(projDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(projDir, 'sess.jsonl'),
      JSON.stringify({
        timestamp: new Date(now - 60_000).toISOString(),
        cwd: 'C:\\demo',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4',
          usage: {
            input_tokens: 1_000_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 500_000
          }
        }
      }) + '\n',
      'utf8'
    );

    const res = await collectClaudeSnapshot({
      homeDir: tmp,
      nowMs: now,
      fiveHourBudgetTokens: 10_000_000,
      sevenDayBudgetTokens: 100_000_000,
      skipRemoteQuota: true
    });
    // weighted = 1M + 0.5M * 3 = 2.5M -> 25% used in 5h (75% left) vs 2.5% used in 7d (97.5% left)
    expect(res.snapshot.bottleneckPercent).toBe(75);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('computes DSH CNY balance ring percentage', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-dsh-'));
    const dshDir = path.join(tmp, '.dsh');
    fs.mkdirSync(dshDir, { recursive: true });
    fs.writeFileSync(
      path.join(dshDir, '.dshw-usage.json'),
      JSON.stringify({ lastBalance: 13.15, history: { '2026-11-28': 1.2 }, events: [] }),
      'utf8'
    );
    const snap = collectDshSnapshot({ homeDir: tmp, ceilingCny: 50, enabled: true });
    expect(snap.balanceCny).toBe(13.15);
    expect(snap.bottleneckPercent).toBe(26.3);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
