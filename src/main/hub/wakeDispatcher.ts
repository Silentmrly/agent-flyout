import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import type { AgentId, CollabMessage } from '../../shared/types';
import { CollabStore } from './collabStore';
import { resolveCodexExecutable } from '../collectors/codex';
import { callConversationService, discoverLiveDaemonHubs } from '../collectors/antigravity';

export const MAX_AUTO_TURNS = 2;
export const WAKE_TIMEOUT_MS = 180_000;

export interface WakeRunner {
  wakeCodex: (opts: {
    prompt: string;
    cwd: string;
    allowWrite: boolean;
    signal: AbortSignal;
  }) => Promise<string>;
  wakeAntigravity: (opts: {
    prompt: string;
    cwd: string;
    allowWrite: boolean;
    signal: AbortSignal;
  }) => Promise<string>;
  wakeClaude: (opts: {
    prompt: string;
    cwd: string;
    allowWrite: boolean;
    signal: AbortSignal;
  }) => Promise<{ mode: 'cli' | 'desktop_handoff'; reply: string }>;
}

const WINDOWS_RUNNABLE_EXTS = ['.exe', '.cmd', '.bat'];
/** Cap on captured stdout/stderr so a chatty CLI cannot grow memory without bound. */
const MAX_CAPTURE_CHARS = 200_000;

/**
 * Pick a spawnable `claude` binary from `where`/`which` output.
 *
 * On Windows `where claude` for an npm install lists an extensionless POSIX shim
 * first, which `spawn` cannot execute, followed by `claude.cmd`. A native install
 * gives `claude.exe`. We only accept runnable extensions and prefer `.exe`.
 */
export function pickClaudeCliCandidate(
  whereOutput: string,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = fs.existsSync
): string | null {
  const candidates: string[] = [];
  for (const line of whereOutput.split(/\r?\n/)) {
    const p = line.trim();
    if (!p) continue;
    const lower = p.toLowerCase();
    // PITFALL: Exclude Microsoft Store Claude Desktop GUI executable
    if (lower.includes('windowsapps') && lower.includes('claude_')) continue;
    if (platform === 'win32' && !WINDOWS_RUNNABLE_EXTS.includes(path.extname(lower))) continue;
    if (!exists(p)) continue;
    candidates.push(p);
  }
  if (platform === 'win32') {
    const exe = candidates.find(c => c.toLowerCase().endsWith('.exe'));
    if (exe) return exe;
  }
  return candidates[0] ?? null;
}

export function findHeadlessClaudeCli(): string | null {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['claude'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 2000
    });
    return pickClaudeCliCandidate(out);
  } catch {
    // not installed
  }
  return null;
}

/**
 * Build a spawn invocation. `.cmd`/`.bat` shims need a shell on Windows (Node
 * refuses to spawn them directly since the CVE-2024-27980 fix). That is only safe
 * because every argument we pass is a fixed flag: the prompt itself always goes
 * through stdin, never through the command line.
 */
export function buildCliInvocation(
  exe: string,
  args: string[],
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; shell: boolean } {
  const ext = path.extname(exe).toLowerCase();
  if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    return { command: `"${exe}"`, args, shell: true };
  }
  return { command: exe, args, shell: false };
}

function killProcessTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      // child.kill() would only end the cmd.exe wrapper (or the CLI launcher) and leave
      // the real agent running in the background.
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on(
        'error',
        () => undefined
      );
    } else {
      child.kill();
    }
  } catch {
    // ignore
  }
}

function appendCapped(buf: string, chunk: string): string {
  const next = buf + chunk;
  return next.length > MAX_CAPTURE_CHARS ? next.slice(-MAX_CAPTURE_CHARS) : next;
}

/**
 * Run an agent CLI with the prompt on stdin. Passing the prompt on stdin avoids the
 * 32,767-character Windows command line limit (Git diff hand-offs easily exceed it)
 * and keeps arbitrary message text away from any shell parsing.
 */
function runCliWithStdin(opts: {
  exe: string;
  args: string[];
  cwd: string;
  input: string;
  signal: AbortSignal;
  label: string;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new Error(`已急停终止 ${opts.label} 执行`));
    const inv = buildCliInvocation(opts.exe, opts.args);
    const child = spawn(inv.command, inv.args, {
      cwd: opts.cwd,
      shell: inv.shell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener('abort', onAbort);
      fn();
    };

    child.stdout?.on('data', d => {
      stdout = appendCapped(stdout, d.toString('utf8'));
    });
    child.stderr?.on('data', d => {
      stderr = appendCapped(stderr, d.toString('utf8'));
    });

    const onAbort = () => {
      killProcessTree(child);
      finish(() => reject(new Error(`已急停终止 ${opts.label} 执行`)));
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });

    child.on('error', err => finish(() => reject(err)));
    child.on('close', code => finish(() => resolve({ code, stdout, stderr })));

    // A CLI that exits before reading stdin raises EPIPE; the close handler reports it.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts.input, 'utf8');
  });
}

function createDefaultRunner(): WakeRunner {
  return {
    async wakeCodex({ prompt, cwd, allowWrite, signal }) {
      const exe = resolveCodexExecutable();
      if (!exe) throw new Error('未找到 codex.exe');
      const args = [
        'exec',
        '--skip-git-repo-check',
        '--sandbox',
        allowWrite ? 'workspace-write' : 'read-only',
        ...(allowWrite ? ['--full-auto'] : []),
        '-' // read the prompt from stdin
      ];
      const { code, stdout, stderr } = await runCliWithStdin({ exe, args, cwd, input: prompt, signal, label: 'Codex' });
      const out = stdout.trim() || stderr.trim();
      if (code === 0) return out || 'Codex 已完成执行（无标准输出）。';
      throw new Error(out || `Codex 退出码 ${code}`);
    },

    async wakeAntigravity({ prompt }) {
      const hubs = discoverLiveDaemonHubs(os.homedir());
      if (hubs.length === 0) {
        throw new Error('Antigravity 未运行，无法调用 ConversationService');
      }
      const res = await callConversationService(hubs[0], 'CreateConversation', {
        title: 'Agent Flyout 协作呼叫',
        model: 'flash',
        tags: ['agent-flyout'],
        prompt: [{ text: prompt }]
      });
      const convId = res?.conversation?.conversationId || res?.conversation?.id || 'created';
      return `已通过 Antigravity ConversationService 发起会话 (${convId})，请通过 MCP 黑板或 Antigravity 窗口查看完整回复。`;
    },

    async wakeClaude({ prompt, cwd, allowWrite, signal }) {
      const cli = findHeadlessClaudeCli();
      if (!cli) {
        return {
          mode: 'desktop_handoff',
          reply:
            '消息已投递至 MCP 协作黑板。当前本机未检测到独立无界面 `claude` CLI（仅安装了 Claude Desktop 桌面端），请在面板点击「拉起 Claude 桌面端」或直接在活跃 Claude 会话中通过 `board_read_messages` 接手处理。'
        };
      }
      // `claude -p` with no prompt argument reads the prompt from stdin.
      const args = ['-p', ...(allowWrite ? [] : ['--permission-mode', 'plan'])];
      const { code, stdout, stderr } = await runCliWithStdin({ exe: cli, args, cwd, input: prompt, signal, label: 'Claude' });
      if (code === 0) return { mode: 'cli', reply: stdout.trim() || 'Claude 已完成应答。' };
      throw new Error(stderr.trim() || `Claude CLI 退出码 ${code}`);
    }
  };
}

interface ActiveWake {
  ctrl: AbortController;
  target: AgentId;
  chainId: string;
  turnCount: number;
  timedOut: boolean;
}

export class WakeDispatcher {
  private activeWakes: Map<string, ActiveWake> = new Map();
  private runner: WakeRunner;

  constructor(private readonly store: CollabStore, runner?: WakeRunner) {
    this.runner = runner || createDefaultRunner();
  }

  hasActiveWakes(): boolean {
    return this.activeWakes.size > 0;
  }

  /**
   * The chain an agent is currently answering, if we woke it. Lets the hub keep
   * counting turns when a woken agent posts back without echoing the chainId.
   */
  getActiveWakeFor(agent: string): { chainId: string; turnCount: number } | null {
    let found: { chainId: string; turnCount: number } | null = null;
    for (const wake of this.activeWakes.values()) {
      if (wake.target !== agent) continue;
      if (!found || wake.turnCount > found.turnCount) {
        found = { chainId: wake.chainId, turnCount: wake.turnCount };
      }
    }
    return found;
  }

  abortAllWakes(): number {
    let count = 0;
    for (const [wakeKey, wake] of this.activeWakes.entries()) {
      wake.ctrl.abort();
      this.store.updateMessageStatus(wakeKey.split(':')[0], 'aborted');
      count += 1;
    }
    this.activeWakes.clear();
    if (count > 0) {
      this.store.postMessage({
        channel: '#global',
        sender: 'system',
        kind: 'system',
        content: `已执行一键急停，中断 ${count} 个正在执行的后台唤醒任务。`
      });
    }
    return count;
  }

  async dispatch(msg: CollabMessage, workspacePath?: string | null): Promise<void> {
    if (!msg.requestReply || !msg.targetAgent) return;

    const targets: AgentId[] =
      msg.targetAgent === 'all' ? ['claude', 'codex', 'antigravity'] : [msg.targetAgent];

    // Enforce 2-round circuit breaker on automatic agent-to-agent loops
    const nextAutoTurn = msg.sender === 'user' ? 1 : msg.autoTurnCount + 1;
    if (nextAutoTurn > MAX_AUTO_TURNS) {
      this.store.updateMessageStatus(msg.id, 'paused_circuit_breaker');
      this.store.postMessage({
        channel: msg.channelId,
        sender: 'system',
        kind: 'system',
        content: `触发防死循环熔断（已连续自动往返 ${MAX_AUTO_TURNS} 轮）。请人工确认后点击「继续放行 2 轮」或直接手动回复。`,
        chainId: msg.chainId,
        autoTurnCount: msg.autoTurnCount
      });
      return;
    }

    const effectiveCwd = workspacePath && fs.existsSync(workspacePath) ? workspacePath : process.cwd();

    for (const target of targets) {
      if (target === msg.sender || target === 'dsh') continue;
      await this.wakeSingleTarget(msg, target, effectiveCwd, nextAutoTurn);
    }
  }

  async resumeCircuitBreaker(pausedMessageId: string, workspacePath?: string | null): Promise<boolean> {
    const channels = this.store.listChannels();
    let targetMsg: CollabMessage | undefined;
    for (const ch of channels) {
      targetMsg = this.store.listMessages(ch.id, 200).find(m => m.id === pausedMessageId);
      if (targetMsg) break;
    }
    if (!targetMsg) return false;
    const resetMsg: CollabMessage = {
      ...targetMsg,
      autoTurnCount: 0,
      requestReply: true
    };
    this.store.updateMessageStatus(targetMsg.id, 'delivered');
    await this.dispatch(resetMsg, workspacePath);
    return true;
  }

  private async wakeSingleTarget(
    msg: CollabMessage,
    target: AgentId,
    cwd: string,
    turnCount: number
  ): Promise<void> {
    let lockAcquired = false;
    // If the agent already held the lock (e.g. via board_acquire_write_lock), it keeps it
    // after this wake; we only release locks that this wake itself took.
    let lockHeldBefore = false;
    if (msg.allowWrite) {
      lockHeldBefore = this.store.getWriteLockHolder(cwd) === target;
      const lockRes = this.store.acquireWriteLock(cwd, target);
      if (!lockRes.ok) {
        this.store.postMessage({
          channel: msg.channelId,
          sender: 'system',
          kind: 'system',
          content: `目录写互斥锁生效：${path.basename(cwd)} 当前正由 ${lockRes.holder} 占用写入，已自动将本次对 ${target} 的唤醒降级为「只读参谋模式」。`,
          chainId: msg.chainId,
          autoTurnCount: turnCount
        });
      } else {
        lockAcquired = true;
      }
    }

    const effectiveWrite = msg.allowWrite && lockAcquired;
    const modePrefix = effectiveWrite
      ? `[授权写入模式 | 工作目录: ${cwd}] 请执行请求并汇报改动结果。`
      : `[只读参谋模式 | 严禁修改任何文件 | 工作目录: ${cwd}] 请仅做只读分析、代码审查或提出补丁建议。`;

    const composedPrompt =
      `${modePrefix}\n\n来自 ${msg.sender} 的协作消息：\n${msg.content}` +
      `\n\n（如需通过 board_post_message 回复或继续协作，请附带 chainId: ${msg.chainId}）`;

    const wakeKey = `${msg.id}:${target}`;
    const wake: ActiveWake = {
      ctrl: new AbortController(),
      target,
      chainId: msg.chainId,
      turnCount,
      timedOut: false
    };
    this.activeWakes.set(wakeKey, wake);
    this.store.updateMessageStatus(msg.id, 'waking');

    const timeoutHandle = setTimeout(() => {
      wake.timedOut = true;
      wake.ctrl.abort();
    }, WAKE_TIMEOUT_MS);

    try {
      let replyText = '';
      const signal = wake.ctrl.signal;
      if (target === 'codex') {
        replyText = await this.runner.wakeCodex({ prompt: composedPrompt, cwd, allowWrite: effectiveWrite, signal });
      } else if (target === 'antigravity') {
        replyText = await this.runner.wakeAntigravity({ prompt: composedPrompt, cwd, allowWrite: effectiveWrite, signal });
      } else if (target === 'claude') {
        const res = await this.runner.wakeClaude({ prompt: composedPrompt, cwd, allowWrite: effectiveWrite, signal });
        replyText = res.reply;
      }

      this.store.updateMessageStatus(msg.id, 'replied');
      this.store.postMessage({
        channel: msg.channelId,
        sender: target,
        targetAgent: msg.sender === 'user' ? null : (msg.sender as AgentId),
        kind: 'chat',
        content: replyText,
        requestReply: false,
        allowWrite: false,
        autoTurnCount: turnCount,
        chainId: msg.chainId
      });
    } catch (err) {
      const reason = wake.timedOut
        ? `执行超过 ${Math.round(WAKE_TIMEOUT_MS / 1000)} 秒未完成，已自动终止`
        : err instanceof Error
          ? err.message
          : String(err);
      this.store.updateMessageStatus(msg.id, wake.ctrl.signal.aborted && !wake.timedOut ? 'aborted' : 'error');
      this.store.postMessage({
        channel: msg.channelId,
        sender: 'system',
        kind: 'system',
        content: `唤醒 ${target} 失败：${reason}`,
        chainId: msg.chainId,
        autoTurnCount: turnCount
      });
    } finally {
      clearTimeout(timeoutHandle);
      this.activeWakes.delete(wakeKey);
      if (lockAcquired && !lockHeldBefore) {
        this.store.releaseWriteLock(cwd, target);
      }
    }
  }
}
