import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { WorkerId } from '../../shared/agents';
import type { RunMode } from '../../shared/domain';
import { discoverDaemons, startConversation } from '../telemetry/providers/antigravity';
import { resolveCodexExecutable } from '../telemetry/providers/codex';

export interface RunRequest {
  prompt: string;
  cwd: string;
  mode: RunMode;
  signal: AbortSignal;
  onOutput(chunk: string): void;
}

/** `handoff` = delivered, but the answer will appear in the agent's own window. */
export interface RunResult {
  reply: string;
  handoff?: boolean;
}

export type Runner = (req: RunRequest) => Promise<RunResult>;
export type Runners = Record<WorkerId, Runner>;

/** Finds an executable on PATH. On Windows a real .exe wins over npm's .cmd shim. */
export function findOnPath(name: string, env = process.env, platform = process.platform): string | null {
  const exts = platform === 'win32' ? ['.exe', '.cmd'] : [''];
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').map(d => d.trim().replace(/^"(.*)"$/, '$1'));
  for (const ext of exts) {
    for (const dir of dirs) {
      if (!dir) continue;
      const file = path.join(dir, name + ext);
      // The Store version of Claude Desktop also answers to `claude`, but it only opens a window.
      if (/windowsapps/i.test(file) && name === 'claude') continue;
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

export function findClaudeCli(homeDir: string): string | null {
  const native = path.join(homeDir, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return findOnPath('claude') ?? (fs.existsSync(native) ? native : null);
}

/** Batch files must go through cmd.exe. Only fixed flags are passed; the prompt always travels over stdin. */
function start(file: string, args: string[], cwd: string): ChildProcess {
  const stdio: ['pipe', 'pipe', 'pipe'] = ['pipe', 'pipe', 'pipe'];
  if (!/\.(cmd|bat)$/i.test(file)) return spawn(file, args, { cwd, windowsHide: true, stdio });
  const quote = (s: string) => (/[\s&()^%!"]/.test(s) ? `"${s}"` : s);
  return spawn('cmd.exe', ['/d', '/s', '/c', `"${[file, ...args].map(quote).join(' ')}"`], {
    cwd,
    windowsHide: true,
    windowsVerbatimArguments: true,
    stdio
  });
}

function kill(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    // The CLI starts helpers of its own; killing only the parent would leave them working.
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
  } else {
    child.kill('SIGTERM');
    setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 3000).unref();
  }
}

export function runCli(file: string, args: string[], req: RunRequest): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (req.signal.aborted) return reject(new Error('已中止'));
    const child = start(file, args, req.cwd);
    let out = '';
    let err = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      out += d;
      req.onOutput(d);
    });
    child.stderr!.setEncoding('utf8').on('data', (d: string) => {
      err = (err + d).slice(-20_000);
      req.onOutput(d);
    });
    const abort = () => {
      kill(child);
      reject(new Error('已中止'));
    };
    req.signal.addEventListener('abort', abort, { once: true });
    child.on('error', e => {
      req.signal.removeEventListener('abort', abort);
      reject(new Error(`启动失败：${e.message}`));
    });
    child.on('close', code => {
      req.signal.removeEventListener('abort', abort);
      if (code === 0) resolve({ reply: out.trim() || '（执行完毕，没有文字输出）' });
      else reject(new Error((err.trim() || out.trim()).slice(-1500) || `退出码 ${code}`));
    });
    child.stdin!.on('error', () => undefined); // the process may exit before reading it all
    child.stdin!.end(req.prompt);
  });
}

export function createRunners(homeDir: string): Runners {
  return {
    async claude(req) {
      const cli = findClaudeCli(homeDir);
      if (!cli) {
        return {
          handoff: true,
          reply:
            '这台机器上没有找到 `claude` 命令行，没法在后台执行。任务已经放在协作板上：打开 Claude 桌面端，让它用 `board_read_messages` 接手即可。'
        };
      }
      return runCli(cli, ['-p', '--permission-mode', req.mode === 'write' ? 'acceptEdits' : 'plan'], req);
    },
    async codex(req) {
      const exe = resolveCodexExecutable() ?? findOnPath('codex');
      if (!exe) throw new Error('没有找到 Codex CLI');
      const sandbox = req.mode === 'write' ? 'workspace-write' : 'read-only';
      return runCli(exe, ['exec', '--skip-git-repo-check', '--sandbox', sandbox, '-'], req);
    },
    async antigravity(req) {
      const [hub] = discoverDaemons(homeDir);
      if (!hub) throw new Error('Antigravity 没有在运行');
      const id = await startConversation(hub, req.prompt);
      return {
        handoff: true,
        reply: `已在 Antigravity 里新开会话${id ? `（${id.slice(0, 8)}）` : ''}，回复请到 Antigravity 窗口查看。`
      };
    }
  };
}
