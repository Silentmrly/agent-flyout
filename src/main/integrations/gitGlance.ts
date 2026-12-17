import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { GitGlanceInfo } from '../../shared/types';

function runGit(cwd: string, args: string[], timeoutMs = 4000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    // core.quotepath=false: show non-ASCII file names (e.g. Chinese) as-is instead of "\346\226\207" escapes.
    execFile('git', ['-c', 'core.quotepath=false', ...args], { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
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
    totalFileCount: files.length,
    diffStat: statRes.stdout.trim()
  };
}

export interface CapturedGitDiff {
  /** Staged + unstaged diff, truncated for the board. '' when there are no tracked changes. */
  diff: string;
  /** New files git diff does not show. */
  untracked: string[];
}

const MAX_DIFF_CHARS = 18000;
const MAX_UNTRACKED_LISTED = 40;

export async function captureGitDiff(workspacePath: string): Promise<CapturedGitDiff> {
  if (!workspacePath || !fs.existsSync(workspacePath)) return { diff: '', untracked: [] };
  const [unstaged, staged, others] = await Promise.all([
    runGit(workspacePath, ['diff', '--no-color']),
    runGit(workspacePath, ['diff', '--cached', '--no-color']),
    runGit(workspacePath, ['ls-files', '--others', '--exclude-standard'])
  ]);
  let diff = [staged.stdout.trim(), unstaged.stdout.trim()].filter(Boolean).join('\n\n');
  if (diff.length > MAX_DIFF_CHARS) {
    // Cut at a line boundary so the last hunk line isn't half a statement.
    const cut = diff.lastIndexOf('\n', MAX_DIFF_CHARS);
    diff = diff.slice(0, cut > 0 ? cut : MAX_DIFF_CHARS) + '\n\n... [Diff 已截断至 18,000 字符]';
  }
  const untracked = others.ok
    ? others.stdout
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean)
    : [];
  return { diff, untracked };
}

/** Message body for a "review my diff" hand-off, or null when there is nothing to review. */
export function buildDiffReviewMessage(workspaceName: string, captured: CapturedGitDiff): string | null {
  if (!captured.diff && captured.untracked.length === 0) return null;
  const parts = [`请审查工作区 \`${workspaceName}\` 的当前 Git 变更（仅限只读分析，指出潜在 Bug 与风险）：`];
  if (captured.diff) {
    parts.push(`\`\`\`diff\n${captured.diff}\n\`\`\``);
  }
  if (captured.untracked.length > 0) {
    const listed = captured.untracked.slice(0, MAX_UNTRACKED_LISTED).map(f => `- ${f}`);
    const more = captured.untracked.length - listed.length;
    parts.push(
      `另有 ${captured.untracked.length} 个未跟踪的新文件（Diff 中不含其内容，如需审查请直接读取）：\n${listed.join('\n')}${
        more > 0 ? `\n- …另 ${more} 个` : ''
      }`
    );
  }
  return parts.join('\n\n');
}
