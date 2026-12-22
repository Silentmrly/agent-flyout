import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { GitGlance } from '../../shared/domain';

const DIFF_LIMIT = 18_000;
const NEW_FILE_LIMIT = 4_000;

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise(resolve =>
    execFile(
      'git',
      // Optional locks off: a glance must never get in the way of a commit the user is making.
      ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
      { cwd, windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
      (err, out) => resolve({ ok: !err, out: out ?? '' })
    )
  );
}

function parseStatus(out: string): Array<{ status: string; path: string }> {
  const files: Array<{ status: string; path: string }> = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length < 4) continue;
    const status = parts[i].slice(0, 2);
    files.push({ status, path: parts[i].slice(3) });
    if (/[RC]/.test(status)) i++; // followed by the original name
  }
  return files;
}

export async function gitGlance(dir: string): Promise<GitGlance> {
  const base: GitGlance = {
    path: dir,
    ok: false,
    branch: '',
    staged: 0,
    modified: 0,
    untracked: 0,
    insertions: 0,
    deletions: 0,
    files: []
  };
  if (!dir || !fs.existsSync(dir)) return { ...base, error: '目录不存在' };
  const [branch, status, stat] = await Promise.all([
    // Works before the first commit too, unlike rev-parse HEAD.
    git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']),
    git(dir, ['status', '--porcelain', '-z']),
    git(dir, ['diff', 'HEAD', '--no-ext-diff', '--shortstat'])
  ]);
  if (!status.ok) return { ...base, error: '不是 Git 仓库' };
  const files = parseStatus(status.out);
  const tracked = files.filter(f => f.status !== '??');
  return {
    ...base,
    ok: true,
    branch: branch.out.trim() || (await git(dir, ['rev-parse', '--short', 'HEAD'])).out.trim(),
    staged: tracked.filter(f => f.status[0] !== ' ').length,
    modified: tracked.filter(f => f.status[1] !== ' ').length,
    untracked: files.length - tracked.length,
    insertions: Number(stat.out.match(/(\d+) insertion/)?.[1] ?? 0),
    deletions: Number(stat.out.match(/(\d+) deletion/)?.[1] ?? 0),
    files: files.slice(0, 40).map(f => ({ ...f, status: f.status.trim() }))
  };
}

/** Uncommitted work as one text: tracked changes plus the contents of small new files. */
export async function gitDiff(dir: string): Promise<string> {
  const tracked = await git(dir, ['diff', 'HEAD', '--no-ext-diff', '--no-color']);
  const parts = [
    tracked.ok
      ? tracked.out.trim()
      : (await git(dir, ['diff', '--cached', '--no-ext-diff', '--no-color'])).out.trim() // no commit yet
  ];
  const fresh = await git(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
  for (const name of fresh.out.split('\0').filter(Boolean).slice(0, 30)) {
    try {
      const file = path.join(dir, name);
      if (fs.statSync(file).size > 200_000) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('\0')) continue; // binary
      const body = text.length > NEW_FILE_LIMIT ? `${text.slice(0, NEW_FILE_LIMIT)}\n…` : text;
      parts.push(`+++ 新文件 ${name}\n${body.replace(/^/gm, '+')}`);
    } catch {
      // vanished meanwhile
    }
  }
  const all = parts.filter(Boolean).join('\n\n');
  return all.length > DIFF_LIMIT ? `${all.slice(0, DIFF_LIMIT)}\n… （改动太长，只附上前 ${DIFF_LIMIT} 个字符）` : all;
}
