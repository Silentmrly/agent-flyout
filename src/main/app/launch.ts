import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { WorkerId } from '../../shared/agents';
import { findClaudeCli, findOnPath } from '../collab/runners';
import { resolveCodexExecutable } from '../telemetry/providers/codex';

/** Resolves once the process has really started; a missing program is an error, not a crash. */
function detached(file: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, detached: true, stdio: 'ignore' });
    child.once('error', err => reject(new Error(`启动失败：${err.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function inTerminal(exe: string, cwd: string): Promise<void> {
  const wt = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'wt.exe');
  if (fs.existsSync(wt)) return detached(wt, ['-d', cwd, exe], cwd);
  return detached('cmd.exe', ['/c', 'start', '', '/D', cwd, exe], cwd);
}

export async function launchAgent(agent: WorkerId, workspacePath: string | null): Promise<void> {
  if (process.platform !== 'win32') throw new Error('打开桌面应用目前只支持 Windows');
  const cwd = workspacePath && fs.existsSync(workspacePath) ? workspacePath : os.homedir();
  switch (agent) {
    case 'claude': {
      const cli = findClaudeCli(os.homedir());
      if (cli && workspacePath) return inTerminal(cli, cwd);
      return detached('explorer.exe', ['shell:AppsFolder\\Claude_pzs8sxrjxfjjc!Claude'], cwd);
    }
    case 'codex': {
      const exe = resolveCodexExecutable() ?? findOnPath('codex');
      if (!exe) throw new Error('没有找到 Codex CLI');
      return inTerminal(exe, cwd);
    }
    case 'antigravity': {
      const local = path.join(process.env.LOCALAPPDATA ?? '', 'agy', 'bin', 'agy.exe');
      const exe = fs.existsSync(local) ? local : findOnPath('agy');
      if (!exe) throw new Error('没有找到 Antigravity');
      return detached(exe, [cwd], cwd);
    }
  }
}
