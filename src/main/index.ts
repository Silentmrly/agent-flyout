import { app, globalShortcut, Menu, nativeImage, nativeTheme, powerMonitor, safeStorage, shell, Tray } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, WORKER_IDS } from '../shared/agents';
import type { AppSettings, ViewState } from '../shared/domain';
import { describeForecast } from '../shared/forecast';
import { DeckWindow } from './app/deckWindow';
import { drawGauge, toBgra } from './app/gaugeIcon';
import { registerIpc } from './app/ipc';
import { appRoot } from './app/pages';
import { Services } from './app/services';
import { StripWindow } from './app/stripWindow';
import { Win32Bridge } from './app/win32Bridge';

const BROADCAST_MS = 50;
const homeDir = process.env.AGENT_FLYOUT_HOME || os.homedir();
const dataDir = process.env.AGENT_FLYOUT_DATA_DIR || path.join(homeDir, '.agent-flyout');

app.setAppUserModelId('com.local.agent-flyout');
// Browser storage is of no use to us; keep Chromium's files out of the user's roaming profile.
app.setPath('userData', path.join(dataDir, 'chromium'));

if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(main);

async function main(): Promise<void> {
  // The default menu brings Ctrl+R and friends, which would reload the strip under the user's hands.
  Menu.setApplicationMenu(null);

  const services = new Services({
    homeDir,
    dataDir,
    scriptsDir: path.join(appRoot, 'scripts'),
    secrets: safeStorage.isEncryptionAvailable()
      ? {
          encrypt: s => safeStorage.encryptString(s).toString('base64'),
          decrypt: s => safeStorage.decryptString(Buffer.from(s, 'base64'))
        }
      : null
  });
  const { settings } = services;
  nativeTheme.themeSource = settings.get().theme;

  const bridge = new Win32Bridge(path.join(appRoot, 'scripts', 'win32-bridge.ps1'), snapshot => {
    services.sessions.setWindows(snapshot.windows);
    strip.setFullscreenHidden(snapshot.fullscreen && settings.get().fullscreenAutoHide);
  });
  bridge.start();
  const strip = new StripWindow(settings, bridge);
  const deck = new DeckWindow(settings, () => strip.win.getBounds());

  /* -------------------------------------------------------------- state */

  const view = (): ViewState => services.view(strip.view(), app.getVersion());
  const beeped = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  const broadcast = () => {
    timer ??= setTimeout(() => {
      timer = null;
      const state = view();
      strip.setBusy(state.popup !== null);
      state.strip = strip.view();
      for (const { win } of [strip, deck]) {
        if (!win.isDestroyed() && win.isVisible()) win.webContents.send('af:state', state);
      }
      paintTray(state);
      for (const a of state.attention) {
        if (a.severity !== 'act' || beeped.has(a.id)) continue;
        beeped.add(a.id);
        if (settings.get().soundOnApproval) shell.beep();
      }
    }, BROADCAST_MS);
  };
  services.onChange(broadcast);
  strip.onChange(broadcast);
  // Hidden windows are not kept up to date, so they catch up when they appear.
  for (const { win } of [strip, deck]) win.on('show', broadcast);

  const updateSettings = (patch: Partial<AppSettings>) => {
    const before = settings.get();
    const after = settings.update(patch);
    const did = (key: keyof AppSettings) => JSON.stringify(before[key]) !== JSON.stringify(after[key]);
    if (did('theme')) nativeTheme.themeSource = after.theme;
    if (did('scale')) {
      strip.applyScale();
      deck.applyScale();
    }
    if (did('edgeDockEnabled')) strip.apply();
    if (did('clickThrough')) strip.applyClickThrough();
    if (did('pinned')) deck.applyPinned();
    if (did('autoStart')) applyAutoStart(after.autoStart);
    if (did('enabledAgents')) {
      for (const id of WORKER_IDS) if (!before.enabledAgents[id] && after.enabledAgents[id]) void services.telemetry.refresh(id);
      if (!before.enabledAgents.dsh && after.enabledAgents.dsh) void services.telemetry.refresh('dsh');
    }
  };

  /* --------------------------------------------------------------- tray */

  const tray = new Tray(gauge([1, 1, 1]));
  let painted = '';
  const paintTray = (state: ViewState) => {
    const shown = WORKER_IDS.map(id => state.agents[id]).filter(a => a.enabled);
    const levels = WORKER_IDS.map(id => (state.agents[id].forecast.binding?.remaining ?? 0) / 100);
    const key = levels.map(l => Math.round(l * 12)).join();
    if (key !== painted) tray.setImage(gauge(levels));
    painted = key;
    const lines = shown.map(a => `${AGENTS[a.agent].name}：${describeForecast(a.forecast, Date.now())}`);
    tray.setToolTip(lines.join('\n').slice(0, 127) || 'Agent Flyout');
  };
  const menu = () => {
    const s = settings.get();
    const check = (label: string, key: 'clickThrough' | 'fullscreenAutoHide' | 'edgeDockEnabled', accelerator?: string) => ({
      label,
      accelerator,
      type: 'checkbox' as const,
      checked: s[key],
      click: () => updateSettings({ [key]: !settings.get()[key] })
    });
    return Menu.buildFromTemplate([
      { label: '打开主面板', accelerator: 'Alt+Shift+A', click: () => deck.show() },
      { label: '派发新任务…', accelerator: 'Alt+Shift+D', click: () => deck.show({ view: 'tasks', compose: true }) },
      { label: '立即刷新额度', click: () => void services.telemetry.refreshAll() },
      { type: 'separator' },
      check('鼠标穿透悬浮条', 'clickThrough', 'Alt+Shift+X'),
      check('全屏时隐藏悬浮条', 'fullscreenAutoHide'),
      check('靠近屏幕边缘时折叠', 'edgeDockEnabled'),
      { type: 'separator' },
      { label: '设置…', click: () => deck.show({ view: 'settings' }) },
      { label: '退出 Agent Flyout', click: () => app.quit() }
    ]);
  };
  tray.on('click', () => deck.toggle());
  tray.on('right-click', () => tray.popUpContextMenu(menu()));

  /* ------------------------------------------------------------- wiring */

  registerIpc({ services, strip, deck, bridge, view, updateSettings, showMenu: () => menu().popup({ window: strip.win }) }, broadcast);
  globalShortcut.register('Alt+Shift+A', () => deck.toggle());
  globalShortcut.register('Alt+Shift+D', () => deck.show({ view: 'tasks', compose: true }));
  globalShortcut.register('Alt+Shift+X', () => updateSettings({ clickThrough: !settings.get().clickThrough }));

  const setAsleep = (flag: boolean) => {
    services.telemetry.setSuspended(flag);
    bridge.setPaused(flag);
  };
  for (const e of ['lock-screen', 'suspend'] as const) powerMonitor.on(e as 'suspend', () => setAsleep(true));
  for (const e of ['unlock-screen', 'resume'] as const) powerMonitor.on(e as 'resume', () => setAsleep(false));

  let stopped = false;
  app.on('second-instance', () => deck.show());
  app.on('before-quit', () => (deck.quitting = true));
  app.on('window-all-closed', () => undefined);
  app.on('will-quit', e => {
    globalShortcut.unregisterAll();
    bridge.stop();
    if (stopped) return;
    e.preventDefault();
    stopped = true;
    // quit() called again from here is ignored while the first one is still being unwound.
    void services.stop().finally(() => app.exit(0));
  });
  await services.start();
  broadcast();
}

function gauge(levels: number[]) {
  const size = 32;
  const tubes = WORKER_IDS.map((id, i) => ({ level: levels[i], color: AGENTS[id].color }));
  return nativeImage.createFromBitmap(toBgra(drawGauge(size, tubes, null, '#8a8a8a')), { width: size, height: size, scaleFactor: 2 });
}

function applyAutoStart(on: boolean): void {
  if (process.platform !== 'win32') return;
  app.setLoginItemSettings(
    app.isPackaged
      ? { openAtLogin: on, path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: [] }
      : { openAtLogin: on, path: 'wscript.exe', args: [`"${path.join(appRoot, 'launch-silent.vbs')}"`] }
  );
}
