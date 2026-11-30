import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAntigravityQuotaGroups, scanAntigravityTranscripts } from '../src/main/collectors/antigravity';
import { scanClaudeLocalLogs } from '../src/main/collectors/claude';
import { scanCodexLocalSessions } from '../src/main/collectors/codex';

describe('Deep Collector Parsing & Edge Cases', () => {
  it('parses real top-level Antigravity transcript.jsonl tokens, thinking tokens, and created_at', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-agy-deep-'));
    const logDir = path.join(tmp, '.gemini', 'antigravity', 'brain', 'conv-123', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });

    const now = Date.now();
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-high',
        input_tokens: 10000,
        cache_read_tokens: 50000,
        output_tokens: 400,
        thinking_tokens: 600,
        created_at: new Date(now - 60_000).toISOString()
      }),
      '{ malformed json line must be skipped cleanly',
      JSON.stringify({
        step_index: 2,
        workspace: 'C:\\my-project',
        usage: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 500 },
        timestamp: new Date(now - 30_000).toISOString()
      })
    ];
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines.join('\n'), 'utf8');

    const res = scanAntigravityTranscripts(tmp, now);
    const today = res.dailyStats[res.dailyStats.length - 1];
    expect(today.inputTokens).toBe(12000);
    expect(today.cachedInputTokens).toBe(50000);
    expect(today.outputTokens).toBe(1500);
    expect(today.totalTokens).toBe(63500);
    expect(today.costUsd).toBeGreaterThan(0);
    expect(res.recentWorkspaces).toContain('C:\\my-project');

    // Also verify ascending sort & clean Chinese bucket labels
    const quota = parseAntigravityQuotaGroups(
      {
        groups: [
          { groupId: 'g1', displayName: 'Pool A', buckets: [{ window: 'FIVE_HOUR', remainingFraction: 0.9 }] },
          { groupId: 'g2', displayName: 'Pool B', buckets: [{ window: 'WEEKLY', remainingFraction: 0.35 }] }
        ]
      },
      null
    );
    expect(quota.windows[0].remainingPercent).toBe(35);
    expect(quota.windows[0].label).toContain('7天');
    expect(quota.windows[1].label).toContain('5h');

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('deduplicates Claude streaming chunks by message.id and reads real ~/.claude.json project paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-claude-deep-'));
    const realProject = path.join(tmp, 'my-hyphenated-app');
    const internalScratch = path.join(tmp, 'AppData', 'Local', 'Claude', 'Data', 'scratch-workspaces', 'abc');
    fs.mkdirSync(realProject, { recursive: true });
    fs.mkdirSync(internalScratch, { recursive: true });

    fs.writeFileSync(
      path.join(tmp, '.claude.json'),
      JSON.stringify({
        projects: {
          [realProject]: { lastCost: 1 },
          [internalScratch]: { lastCost: 0 }
        }
      }),
      'utf8'
    );

    const projLogDir = path.join(tmp, '.claude', 'projects', 'C--my-hyphenated-app');
    fs.mkdirSync(projLogDir, { recursive: true });
    const now = Date.now();
    // Same message.id streamed twice; only highest output chunk (300) should count
    const lines = [
      JSON.stringify({
        timestamp: new Date(now - 5000).toISOString(),
        message: {
          id: 'msg_stream_1',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 2000, output_tokens: 40 }
        }
      }),
      JSON.stringify({
        timestamp: new Date(now - 4000).toISOString(),
        message: {
          id: 'msg_stream_1',
          model: 'claude-sonnet-4',
          usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 2000, output_tokens: 300 }
        }
      })
    ];
    fs.writeFileSync(path.join(projLogDir, 'chat.jsonl'), lines.join('\n'), 'utf8');

    const res = scanClaudeLocalLogs(tmp, now);
    const today = res.dailyStats[res.dailyStats.length - 1];
    expect(today.outputTokens).toBe(300);
    expect(today.cachedInputTokens).toBe(2000);
    expect(today.totalTokens).toBe(100 + 50 + 2000 + 300);
    expect(res.recentWorkspaces).toContain(realProject);
    expect(res.recentWorkspaces).not.toContain(internalScratch);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('tracks Codex delta vs cumulative tokens and exec_approval_request pending state', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-codex-deep-'));
    const sessDir = path.join(tmp, '.codex', 'sessions', '2026', '11');
    fs.mkdirSync(sessDir, { recursive: true });
    const now = Date.now();
    const lines = [
      JSON.stringify({ timestamp: new Date(now - 30_000).toISOString(), type: 'session_meta', payload: { cwd: 'C:\\work\\repo' } }),
      JSON.stringify({ timestamp: new Date(now - 25_000).toISOString(), type: 'turn_context', payload: { model: 'gpt-5' } }),
      JSON.stringify({
        timestamp: new Date(now - 20_000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 50 } }
        }
      }),
      JSON.stringify({
        timestamp: new Date(now - 10_000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 2500, cached_input_tokens: 1400, output_tokens: 350, reasoning_output_tokens: 50 } }
        }
      }),
      JSON.stringify({
        timestamp: new Date(now - 2_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'exec_approval_request', command: 'npm test' }
      })
    ];
    fs.writeFileSync(path.join(sessDir, 'rollout.jsonl'), lines.join('\n'), 'utf8');

    const res = scanCodexLocalSessions(tmp, now);
    const today = res.dailyStats[res.dailyStats.length - 1];
    expect(today.cachedInputTokens).toBe(1400);
    expect(today.inputTokens).toBe(1100); // 2500 - 1400 uncached
    expect(today.outputTokens).toBe(400);
    expect(res.latestApprovalPending).toBe(true);
    expect(res.recentWorkspaces).toContain('C:\\work\\repo');

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
