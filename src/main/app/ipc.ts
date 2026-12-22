import { app, clipboard, dialog, ipcMain, shell, type WebContents } from 'electron';
import fs from 'node:fs';
import type { Handlers, Reply } from '../../shared/contract';
import type { AppSettings } from '../../shared/domain';
import { gitDiff, gitGlance } from '../integrations/git';
import { probeNetwork } from '../net/proxy';
import type { DeckWindow } from './deckWindow';
import { launchAgent } from './launch';
import type { Services } from './services';
import type { StripWindow } from './stripWindow';
import type { Win32Bridge } from './win32Bridge';

export interface IpcDeps {
  services: Services;
  strip: StripWindow;
  deck: DeckWindow;
  bridge: Win32Bridge;
  view(): ReturnType<Services['view']>;
  updateSettings(patch: Partial<AppSettings>): void;
  showMenu(): void;
}

function createHandlers({ services: s, strip, deck, bridge, view, updateSettings, showMenu }: IpcDeps): Handlers {
  return {
    'state.get': () => view(),
    'quota.refresh': () => s.telemetry.refreshAll(),

    'attention.dismiss': ({ id }) => s.attention.dismiss(id),
    'attention.dismissAll': () => s.attention.dismissAll(),
    'session.focus': async ({ agent, workspacePath, hwnd }) => {
      const target = hwnd ?? s.sessions.findWindow(agent, workspacePath)?.hwnd;
      return target ? bridge.focus(target) : false;
    },
    'agent.launch': ({ agent, workspacePath }) => launchAgent(agent, workspacePath),

    'task.submit': async task => {
      const dir = task.attachDiff ? s.board.resolve(task.workspaceId).path : null;
      const diff = dir ? await gitDiff(dir) : '';
      if (task.attachDiff && !diff) throw new Error('这个目录没有未提交的改动');
      if (task.threadId) s.attention.resolve(`held:${task.threadId}`);
      return s.engine.submit(task, { diff });
    },
    'thread.get': ({ threadId }) => s.board.thread(threadId),
    'thread.delete': ({ threadId }) => {
      for (const run of s.engine.activeRuns()) if (run.threadId === threadId) s.engine.abort(run.id);
      s.attention.resolve(`held:${threadId}`);
      s.board.deleteThread(threadId);
    },
    'thread.resume': ({ threadId }) => {
      s.attention.resolve(`held:${threadId}`);
      return s.engine.resume(threadId);
    },
    'run.abort': ({ runId }) => s.engine.abort(runId),
    'run.abortAll': () => s.engine.abortAll(),
    'run.retry': ({ runId }) => s.engine.retry(runId),
    'workspace.pick': async () => {
      const { filePaths } = await dialog.showOpenDialog(deck.win, { title: '选择项目目录', properties: ['openDirectory'] });
      return filePaths[0] ? s.board.resolve(filePaths[0]) : null;
    },
    'workspace.read': ({ workspaceId }) => s.board.markRead(workspaceId),
    'lock.release': ({ workspacePath }) => s.locks.force(workspacePath),
    'prompts.list': () => s.settings.getPrompts(),
    'prompts.save': prompts => s.settings.savePrompts(prompts),
    'git.glance': ({ path }) => gitGlance(path),

    'ledger.report': ({ days }) => s.telemetry.ledger.report(Math.min(365, Math.max(1, Math.round(days))), Date.now()),

    'mcp.report': () => s.mcp.report(),
    'mcp.toggle': ({ agent, name, on }) => s.mcp.toggle(agent, name, on),
    'mcp.save': ({ config, targets }) => s.mcp.save(config, targets),
    'mcp.remove': ({ name }) => s.mcp.remove(name),
    'mount.apply': ({ agents }) => s.mounts.mount(agents),
    'mount.remove': ({ agents }) => s.mounts.unmount(agents),
    'mount.refresh': () => s.mounts.refresh(),
    'net.probe': async () => (s.net = await probeNetwork()),

    'settings.update': patch => {
      updateSettings(patch);
      return s.settings.view();
    },
    'settings.setClaudeToken': ({ token }) => {
      s.settings.setClaudeToken(token);
      void s.telemetry.refresh('claude');
      return s.settings.view();
    },

    'strip.size': size => strip.setSize(size),
    'strip.hover': ({ over }) => strip.setHover(over),
    'strip.drag': ({ phase }) => ({ start: () => strip.dragStart(), move: () => strip.dragMove(), end: () => strip.dragEnd() })[phase](),
    'strip.menu': () => showMenu(),
    'deck.open': to => deck.show(to),
    'deck.toggle': () => deck.toggle(),
    'deck.hide': () => deck.hide(),
    'app.copy': ({ text }) => clipboard.writeText(text),
    'app.openPath': async ({ path }) => {
      // Folders and config files only: opening "a path" must not become running a program.
      if (!fs.existsSync(path)) throw new Error('路径不存在');
      if (fs.statSync(path).isDirectory()) await shell.openPath(path);
      else shell.showItemInFolder(path);
    },
    'app.quit': () => app.quit()
  };
}

/** After these nothing on screen changed, so there is no reason to send the state again. */
const QUIET = new Set(['state.get', 'strip.size', 'strip.hover', 'strip.drag', 'thread.get', 'git.glance', 'ledger.report', 'app.copy']);

export function registerIpc(deps: IpcDeps, onHandled: () => void): void {
  const trusted = (wc: WebContents) => wc === deps.strip.win.webContents || wc === deps.deck.win.webContents;
  for (const [name, handler] of Object.entries(createHandlers(deps))) {
    ipcMain.handle(`af:${name}`, async (event, input): Promise<Reply> => {
      if (!trusted(event.sender)) return { ok: false, error: 'forbidden' };
      try {
        const value = await (handler as (i: unknown) => unknown)(input);
        if (!QUIET.has(name)) onHandled();
        return { ok: true, value };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }
}
