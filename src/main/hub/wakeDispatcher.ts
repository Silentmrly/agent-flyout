import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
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

export function findHeadlessClaudeCli(): string | null {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['claude'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 2000
    });
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (!p) continue;
      // PITFALL: Exclude Microsoft Store Claude Desktop GUI executable
      if (p.toLowerCase().includes('windowsapps') && p.toLowerCase().includes('claude_')) {
        continue;
      }
      if (fs.existsSync(p)) return p;
    }
  } catch {
    // not installed
  }
  return null;
}

function createDefaultRunner(): WakeRunner {
  return {
    wakeCodex({ prompt, cwd, allowWrite, signal }) {
      return new Promise((resolve, reject) => {
        const exe = resolveCodexExecutable();
        if (!exe) return reject(new Error('未找到 codex.exe'));
        const args = [
          'exec',
          '--skip-git-repo-check',
          '-C',
          cwd,
          '--sandbox',
          allowWrite ? 'workspace-write' : 'read-only',
          ...(allowWrite ? ['--full-auto'] : []),
          prompt
        ];
        const child = spawn(exe, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });

        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', d => {
          stdout += d.toString('utf8');
        });
        child.stderr?.on('data', d => {
          stderr += d.toString('utf8');
        });

        const onAbort = () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new Error('已急停终止 Codex 执行'));
        };
        signal.addEventListener('abort', onAbort, { once: true });

        child.on('error', err => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        });
        child.on('close', code => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) return;
          const out = stdout.trim() || stderr.trim();
          if (code === 0) {
            resolve(out || 'Codex 已完成执行（无标准输出）。');
          } else {
            reject(new Error(out || `Codex 退出码 ${code}`));
          }
        });
      });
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
      return new Promise((resolve, reject) => {
        const args = ['-p', prompt];
        if (!allowWrite) {
          args.push('--permission-mode', 'plan');
        }
        const child = spawn(cli, args, {
          cwd,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', d => {
          stdout += d.toString('utf8');
        });
        child.stderr?.on('data', d => {
          stderr += d.toString('utf8');
        });
        const onAbort = () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new Error('已急停终止 Claude 执行'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        child.on('error', err => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        });
        child.on('close', code => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) return;
          if (code === 0) {
            resolve({ mode: 'cli', reply: stdout.trim() || 'Claude 已完成应答。' });
          } else {
            reject(new Error(stderr.trim() || `Claude CLI 退出码 ${code}`));
          }
        });
      });
    }
  };
}

export class WakeDispatcher {
  private activeControllers: Map<string, AbortController> = new Map();
  private runner: WakeRunner;

  constructor(private readonly store: CollabStore, runner?: WakeRunner) {
    this.runner = runner || createDefaultRunner();
  }

  hasActiveWakes(): boolean {
    return this.activeControllers.size > 0;
  }

  abortAllWakes(): number {
    let count = 0;
    for (const [msgId, ctrl] of this.activeControllers.entries()) {
      ctrl.abort();
      this.store.updateMessageStatus(msgId, 'aborted');
      count += 1;
    }
    this.activeControllers.clear();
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
    if (msg.allowWrite) {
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

    const composedPrompt = `${modePrefix}\n\n来自 ${msg.sender} 的协作消息：\n${msg.content}`;

    const ctrl = new AbortController();
    const wakeKey = `${msg.id}:${target}`;
    this.activeControllers.set(wakeKey, ctrl);
    this.store.updateMessageStatus(msg.id, 'waking');

    const timeoutHandle = setTimeout(() => {
      ctrl.abort();
    }, WAKE_TIMEOUT_MS);

    try {
      let replyText = '';
      if (target === 'codex') {
        replyText = await this.runner.wakeCodex({
          prompt: composedPrompt,
          cwd,
          allowWrite: effectiveWrite,
          signal: ctrl.signal
        });
      } else if (target === 'antigravity') {
        replyText = await this.runner.wakeAntigravity({
          prompt: composedPrompt,
          cwd,
          allowWrite: effectiveWrite,
          signal: ctrl.signal
        });
      } else if (target === 'claude') {
        const res = await this.runner.wakeClaude({
          prompt: composedPrompt,
          cwd,
          allowWrite: effectiveWrite,
          signal: ctrl.signal
        });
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
      this.store.updateMessageStatus(msg.id, ctrl.signal.aborted ? 'aborted' : 'error');
      this.store.postMessage({
        channel: msg.channelId,
        sender: 'system',
        kind: 'system',
        content: `唤醒 ${target} 失败：${err instanceof Error ? err.message : String(err)}`,
        chainId: msg.chainId,
        autoTurnCount: turnCount
      });
    } finally {
      clearTimeout(timeoutHandle);
      this.activeControllers.delete(wakeKey);
      if (lockAcquired) {
        this.store.releaseWriteLock(cwd, target);
      }
    }
  }
}
