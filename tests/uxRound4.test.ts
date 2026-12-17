import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { errorText } from '../src/shared/format';
import { channelIdForWorkspace } from '../src/renderer/components/collabHandoff';
import { buildDiffReviewMessage, captureGitDiff, getGitGlance } from '../src/main/integrations/gitGlance';
import { CollectorOrchestrator, type AgentCollectors } from '../src/main/collectors/orchestrator';
import { AppDatabase } from '../src/main/storage/db';
import type { AgentQuotaSnapshot, CollabChannel } from '../src/shared/types';

describe('errorText', () => {
  it('strips the Electron IPC wrapper so only the real reason is shown', () => {
    expect(
      errorText(new Error("Error invoking remote method 'collab:sendGitDiff': Error: 工作区没有未提交的改动，无需送审"))
    ).toBe('工作区没有未提交的改动，无需送审');
    expect(errorText('plain')).toBe('plain');
    expect(errorText(new TypeError('TypeError: x is undefined'))).toBe('x is undefined');
    expect(errorText(undefined)).toBe('未知错误');
  });
});

describe('channelIdForWorkspace', () => {
  const ch = (id: string, workspacePath: string | null): CollabChannel => ({
    id,
    name: id,
    workspacePath,
    unreadCount: 0,
    lastMessageAtMs: 0
  });
  it('matches the hub channel regardless of case or trailing slash', () => {
    const channels = [ch('#global', null), ch('c:\\work\\app', 'C:\\Work\\App')];
    expect(channelIdForWorkspace(channels, 'C:\\work\\APP\\')).toBe('c:\\work\\app');
    expect(channelIdForWorkspace(channels, null)).toBe('#global');
    // unknown workspace: same key the hub would create on first use
    expect(channelIdForWorkspace(channels, 'D:\\New\\Repo')).toBe('d:\\new\\repo');
  });
});

describe('git hand-off', () => {
  const hasGit = (() => {
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it('does not build a review request when there is nothing to review', () => {
    expect(buildDiffReviewMessage('app', { diff: '', untracked: [] })).toBeNull();
    const msg = buildDiffReviewMessage('app', { diff: '', untracked: ['新文件.ts'] })!;
    expect(msg).toMatch('新文件.ts');
    expect(msg).not.toMatch('```diff');
  });

  it('shows non-ASCII file names and lists untracked files', async () => {
    if (!hasGit) return;
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'af-git-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, '说明.md'), 'a\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(repo, '说明.md'), 'b\n');
    fs.writeFileSync(path.join(repo, '新增.ts'), 'x\n');

    const glance = await getGitGlance(repo);
    expect(glance.files.map(f => f.path)).toContain('说明.md');
    expect(glance.totalFileCount).toBe(2);

    const captured = await captureGitDiff(repo);
    expect(captured.diff).toMatch('说明.md');
    expect(captured.untracked).toEqual(['新增.ts']);
    fs.rmSync(repo, { recursive: true, force: true });
  });
});

describe('alerts', () => {
  const snap = (bottleneck: number): AgentQuotaSnapshot => ({
    agent: 'claude',
    displayName: 'Claude',
    enabled: true,
    planLabel: null,
    bottleneckPercent: bottleneck,
    windows: [],
    activityState: 'idle',
    lastUpdatedMs: Date.now(),
    dataSource: 'official',
    todayStats: { date: '2026-12-17', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    sevenDayStats: [],
    sevenDayTotalTokens: 0,
    sevenDayTotalCostUsd: 0
  });

  it('a lingering "turn finished" toast no longer hides a low-quota warning', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-alert-'));
    const db = new AppDatabase(dir);
    db.updateSettings({ enabledAgents: { claude: true, codex: false, antigravity: false, dsh: false } });
    let pct = 80;
    const collectors = {
      claude: async () => ({ snapshot: snap(pct), recentWorkspaces: [] })
    } as unknown as AgentCollectors;
    const orch = new CollectorOrchestrator(db, collectors);
    orch.handleHookEvent({ agent: 'claude', event: 'completed', cwd: undefined });
    expect(orch.getActiveAlert()?.kind).toBe('completed');
    pct = 9;
    await orch.refreshAgent('claude');
    expect(orch.getActiveAlert()?.kind).toBe('low_quota');
    orch.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
