import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';

/** dist/main/main/app → project root, both in development and in the packaged app. */
export const appRoot = path.resolve(__dirname, '..', '..', '..', '..');
export const preloadPath = path.join(__dirname, '..', 'preload.js');
const DEV_SERVER = 'http://127.0.0.1:5173';

export function loadPage(win: BrowserWindow, page: 'strip' | 'deck'): void {
  const file = path.join(appRoot, 'dist', 'renderer', `${page}.html`);
  if (process.env.AGENT_FLYOUT_DEV !== '1' && fs.existsSync(file)) void win.loadFile(file);
  else void win.loadURL(`${DEV_SERVER}/${page}.html`);
}

/** Our pages only ever show themselves. Text from agents may contain links, which must not take over a window. */
export function guard(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, done) => done(false));
}
