import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { GitGlanceInfo } from '../../shared/types';

function runGit(cwd: string, args: string[], timeoutMs = 4000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile('git', args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, stdout: stdout || '', stderr: stderr || err.message });
      } else {
        resolve({ ok: true, stdout: stdout || '', stderr: stderr || '' });
      }
    });
  });
}

export async function getGitGlance(workspacePath: string): Promise<GitGlanceInfo> {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    return {
      workspacePath: workspacePath || '',
      isRepo: false,
      branch: '-',
      modifiedCount: 0,
      untrackedCount: 0,
      stagedCount: 0,
      files: [],
      diffStat: '',
      error: '目录不存在'
    };
  }

  const branchRes = await runGit(workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branchRes.ok) {
    return {
      workspacePath,
      isRepo: false,
      branch: '-',
      modifiedCount: 0,
      untrackedCount: 0,
      stagedCount: 0,
      files: [],
      diffStat: '',
      error: '当前目录不是 Git 仓库'
    };
  }

  const [statusRes, statRes] = await Promise.all([
    runGit(workspacePath, ['status', '--porcelain']),
    runGit(workspacePath, ['diff', '--stat'])
  ]);

  const files: Array<{ status: string; path: string }> = [];
  let modifiedCount = 0;
  let untrackedCount = 0;
  let stagedCount = 0;

  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const file = line.slice(3).trim();
    files.push({ status: code.trim() || 'M', path: file });
    if (code === '??') {
      untrackedCount++;
    } else {
      if (code[0] && code[0] !== ' ') stagedCount++;
      if (code[1] && code[1] !== ' ') modifiedCount++;
    }
  }

  return {
    workspacePath,
    isRepo: true,
    branch: branchRes.stdout.trim() || 'HEAD',
    modifiedCount,
    untrackedCount,
    stagedCount,
    files: files.slice(0, 30),
    diffStat: statRes.stdout.trim()
  };
}

export async function captureGitDiffText(workspacePath: string): Promise<string> {
  if (!workspacePath || !fs.existsSync(workspacePath)) return '';
  const [unstaged, staged] = await Promise.all([
    runGit(workspacePath, ['diff', '--no-color']),
    runGit(workspacePath, ['diff', '--cached', '--no-color'])
  ]);
  const combined = [staged.stdout.trim(), unstaged.stdout.trim()].filter(Boolean).join('\n\n');
  if (combined.length > 18000) {
    return combined.slice(0, 18000) + '\n\n... [Diff 已截断至 18,000 字符]';
  }
  return combined || '（当前工作区没有未提交的 Diff 变更）';
}
