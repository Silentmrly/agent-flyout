import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerMonitor,
  shell,
  Tray
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import type {
  AgentId,
  AppSettings,
  CollabMessageKind,
  FullStatePayload,
  McpServerConfig,
  PromptTemplate,
  ProxyHealthState
} from '../shared/types';
import { AppDatabase } from './storage/db';
import { CollectorOrchestrator } from './collectors/orchestrator';
import { CollabStore } from './hub/collabStore';
import { WakeDispatcher } from './hub/wakeDispatcher';
import { LocalHubServer } from './hub/httpServer';
import { ConfigMountManager } from './integrations/configManager';
import { McpSyncManager, type McpTargetAgent } from './integrations/mcpSync';
import { buildDiffReviewMessage, captureGitDiff, getGitGlance } from './integrations/gitGlance';
import { probeAllEndpoints } from './net/proxy';
import { resolveCodexExecutable } from './collectors/codex';
import { WindowManager } from './windowManager';

const appRoot = path.resolve(__dirname, '..', '..', '..');
const isSelfTest = process.env.AGENT_FLYOUT_SELFTEST === '1';

if (!isSelfTest) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    process.exit(0);
  }
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let db: AppDatabase;
let orchestrator: CollectorOrchestrator;
let collabStore: CollabStore;
let wakeDispatcher: WakeDispatcher;
let hubServer: LocalHubServer;
let configManager: ConfigMountManager;
let mcpSync: McpSyncManager;
let windowManager: WindowManager;
let isContextMenuOpen = false;
let latestProxyHealth: ProxyHealthState = {
  proxyEnabled: false,
  proxyServer: null,
  checkedAtMs: 0,
  endpoints: []
};

function createTrayIcon() {
  // 16x16 crisp monochrome-friendly PNG data URL
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
    <rect x="1" y="1" width="14" height="14" rx="4" fill="#1F2937" stroke="#60A5FA" stroke-width="1.4"/>
    <circle cx="5.2" cy="8" r="1.6" fill="#34D399"/>
    <circle cx="8.5" cy="8" r="1.6" fill="#60A5FA"/>
    <circle cx="11.5" cy="8" r="1.6" fill="#FBBF24"/>
  </svg>`;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
}

function buildFullState(): FullStatePayload {
  const settings = db.getSettings();
  const recent = orchestrator.getRecentWorkspaces();
  if (!settings.activeWorkspace && recent.length > 0) {
    settings.activeWorkspace = recent[0];
  }
  return {
    snapshots: orchestrator.getSnapshots(),
    sessions: orchestrator.getSessions(),
    channels: collabStore.listChannels(),
    writeLocks: collabStore.listWriteLocks(),
    activeAlert: orchestrator.getActiveAlert(),
    settings,
    mountStatus: configManager.getStatus(),
    recentWorkspaces: recent,
    proxyHealth: latestProxyHealth,
    windowMode: windowManager.getMode()
  };
}

function broadcastState(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  windowManager.setHasActiveAlert(Boolean(orchestrator.getActiveAlert()));
  mainWindow.webContents.send('app:stateUpdated', buildFullState());
}

function showTrayOrContextMenu(): void {
  const settings = db.getSettings();
  const menu = Menu.buildFromTemplate([
    {
      label: windowManager.getMode() === 'flyout' ? '收起为胶囊' : '展开主面板 (Alt+Shift+A)',
      click: () => windowManager.toggleMode()
    },
    {
      label: '立即刷新三端额度',
      click: () => void orchestrator.refreshAll()
    },
    { type: 'separator' },
    {
      label: '鼠标穿透模式 (Alt+Shift+X)',
      type: 'checkbox',
      checked: settings.clickThrough,
      click: item => {
        db.updateSettings({ clickThrough: item.checked });
        windowManager.applyClickThrough(item.checked);
        broadcastState();
      }
    },
    {
      label: '图钉固定面板常开',
      type: 'checkbox',
      checked: settings.pinned,
      click: item => {
        db.updateSettings({ pinned: item.checked });
        broadcastState();
      }
    },
    {
      label: '全屏应用自动隐身',
      type: 'checkbox',
      checked: settings.fullscreenAutoHide,
      click: item => {
        db.updateSettings({ fullscreenAutoHide: item.checked });
        broadcastState();
      }
    },
    {
      label: '靠近边缘自动贴边收起',
      type: 'checkbox',
      checked: settings.edgeDockEnabled,
      click: item => {
        const next = db.updateSettings({ edgeDockEnabled: item.checked });
        windowManager.applyEdgeDockSetting(next.edgeDockEnabled);
        broadcastState();
      }
    },
    { type: 'separator' },
    {
      label: '退出 Agent Flyout',
      click: () => app.quit()
    }
  ]);
  isContextMenuOpen = true;
  menu.popup({
    window: mainWindow ?? undefined,
    callback: () => {
      isContextMenuOpen = false;
    }
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 270,
    height: 48,
    title: '',
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.on('page-title-updated', e => e.preventDefault());
  mainWindow.on('will-resize', e => e.preventDefault());

  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });

  const rendererHtml = path.join(appRoot, 'dist', 'renderer', 'index.html');
  if (fs.existsSync(rendererHtml)) {
    void mainWindow.loadFile(rendererHtml);
  } else {
    void mainWindow.loadURL('http://127.0.0.1:5173');
  }

  mainWindow.once('ready-to-show', async () => {
    windowManager.attachWindow(mainWindow!);
    await windowManager.ensurePopupStyle();
    windowManager.applyClickThrough(db.getSettings().clickThrough);
    mainWindow?.showInactive();
    void windowManager.ensurePopupStyle();
  });
}

function registerIpc(): void {
  ipcMain.handle('app:getState', () => buildFullState());
  ipcMain.handle('app:refreshAll', async () => {
    await orchestrator.refreshAll();
  });
  ipcMain.handle('win:setMode', (_ev, mode: 'capsule' | 'flyout') => {
    windowManager.setMode(mode);
    broadcastState();
  });
  ipcMain.on(
    'win:capsuleLayout',
    (_ev, pillWidth: number, pillHeight: number, alertWidth: number, alertHeight: number) => {
      windowManager.reportCapsuleLayout(pillWidth, pillHeight, alertWidth, alertHeight);
    }
  );
  ipcMain.on('win:moveBy', (_ev, dx: number, dy: number) => {
    windowManager.moveBy(dx, dy);
  });
  ipcMain.on('win:commitDrag', () => {
    windowManager.commitDragEnd();
    broadcastState();
  });
  ipcMain.on('win:edgeHover', (_ev, hovered: boolean) => {
    windowManager.setEdgeHover(hovered);
  });
  ipcMain.on('win:contextMenu', () => {
    showTrayOrContextMenu();
  });
  ipcMain.handle('app:dismissAlert', () => {
    orchestrator.dismissAlert();
  });

  ipcMain.handle(
    'win:focusAgentWindow',
    async (_ev, opts: { hwnd?: string; agent?: AgentId; workspacePath?: string | null }) => {
      let targetHwnd = opts.hwnd;
      if (!targetHwnd && opts.agent) {
        targetHwnd = orchestrator.findWindowForAgent(opts.agent, opts.workspacePath)?.hwnd;
      }
      if (!targetHwnd) return false;
      return windowManager.focusHwnd(targetHwnd);
    }
  );

  ipcMain.handle('settings:update', (_ev, patch: Partial<AppSettings>) => {
    const prev = db.getSettings();
    const updated = db.updateSettings(patch);
    if (patch.scale !== undefined && patch.scale !== prev.scale) {
      windowManager.applyScale();
    }
    if (patch.edgeDockEnabled !== undefined && patch.edgeDockEnabled !== prev.edgeDockEnabled) {
      windowManager.applyEdgeDockSetting(updated.edgeDockEnabled);
    }
    if (patch.enabledAgents !== undefined || patch.showDshBadge !== undefined) {
      orchestrator.syncEnabledFlags();
      for (const id of ['claude', 'codex', 'antigravity', 'dsh'] as AgentId[]) {
        if (!prev.enabledAgents[id] && updated.enabledAgents[id]) {
          void orchestrator.refreshAgent(id);
        }
      }
      windowManager.applyBounds();
    }
    if (patch.clickThrough !== undefined) {
      windowManager.applyClickThrough(patch.clickThrough);
    }
    if (patch.autoStart !== undefined && process.platform === 'win32') {
      if (app.isPackaged) {
        const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
        app.setLoginItemSettings({
          openAtLogin: patch.autoStart,
          path: exePath,
          args: []
        });
      } else {
        const vbsPath = path.join(appRoot, 'launch-silent.vbs');
        app.setLoginItemSettings({
          openAtLogin: patch.autoStart,
          path: 'wscript.exe',
          args: [`"${vbsPath}"`]
        });
      }
    }
    broadcastState();
    return updated;
  });

  ipcMain.handle('collab:listMessages', (_ev, channelId: string) => collabStore.listMessages(channelId));
  ipcMain.handle(
    'collab:postMessage',
    (_ev, input: {
      channelId: string;
      targetAgent?: AgentId | 'all' | null;
      kind?: CollabMessageKind;
      content: string;
      requestReply: boolean;
      allowWrite: boolean;
    }) => {
      const ch = collabStore.resolveChannel(input.channelId);
      const msg = collabStore.postMessage({
        channel: ch.id,
        sender: 'user',
        targetAgent: input.targetAgent,
        kind: input.kind || 'chat',
        content: input.content,
        requestReply: input.requestReply,
        allowWrite: input.allowWrite
      });
      if (msg.requestReply && msg.targetAgent) {
        void wakeDispatcher.dispatch(msg, ch.workspacePath);
      }
      return msg;
    }
  );
  ipcMain.handle('collab:resumeCircuitBreaker', (_ev, messageId: string, workspacePath?: string | null) =>
    wakeDispatcher.resumeCircuitBreaker(messageId, workspacePath)
  );
  ipcMain.handle('collab:abortAll', () => wakeDispatcher.abortAllWakes());
  ipcMain.handle('collab:clearChannel', (_ev, channelId: string) => collabStore.clearChannel(channelId));
  ipcMain.handle('collab:markRead', (_ev, channelId: string) => collabStore.markChannelRead(channelId));
  ipcMain.handle('collab:forceUnlock', (_ev, workspacePath: string) => collabStore.forceReleaseWriteLock(workspacePath));
  ipcMain.handle(
    'collab:sendGitDiff',
    async (_ev, channelId: string, workspacePath: string, targetAgent: AgentId | 'all') => {
      const content = buildDiffReviewMessage(path.basename(workspacePath), await captureGitDiff(workspacePath));
      if (!content) {
        // Don't wake an agent (and spend its quota) to review nothing.
        throw new Error('工作区没有未提交的改动，无需送审');
      }
      const ch = collabStore.resolveChannel(channelId || workspacePath);
      const msg = collabStore.postMessage({
        channel: ch.id,
        sender: 'user',
        targetAgent,
        kind: 'handoff_diff',
        content,
        requestReply: true,
        allowWrite: false
      });
      void wakeDispatcher.dispatch(msg, workspacePath);
      return msg;
    }
  );

  ipcMain.handle('launcher:launch', async (_ev, agent: AgentId, workspacePath?: string | null) => {
    const cwd = workspacePath && fs.existsSync(workspacePath) ? workspacePath : process.cwd();
    try {
      if (agent === 'claude') {
        const child = spawn('explorer.exe', ['shell:AppsFolder\\Claude_pzs8sxrjxfjjc!Claude'], {
          detached: true,
          stdio: 'ignore'
        });
        child.unref();
        return { ok: true };
      }
      if (agent === 'codex') {
        const exe = resolveCodexExecutable();
        if (!exe) return { ok: false, error: '未找到 codex.exe' };
        let hasWt = false;
        try {
          execFileSync('where.exe', ['wt.exe'], { windowsHide: true, timeout: 1500 });
          hasWt = true;
        } catch {
          hasWt = false;
        }
        const child = hasWt
          ? spawn('wt.exe', ['-d', cwd, exe], { detached: true, stdio: 'ignore' })
          : spawn(exe, [], { cwd, detached: true, stdio: 'ignore' });
        child.unref();
        return { ok: true };
      }
      if (agent === 'antigravity') {
        const localAppData = process.env.LOCALAPPDATA || '';
        const agy = path.join(localAppData, 'agy', 'bin', 'agy.exe');
        const exe = fs.existsSync(agy) ? agy : 'agy';
        const child = spawn(exe, [cwd], { detached: true, windowsHide: true, stdio: 'ignore' });
        child.unref();
        return { ok: true };
      }
      return { ok: false, error: '不支持的启动目标' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('prompts:list', () => db.getPrompts());
  ipcMain.handle('prompts:save', (_ev, prompts: PromptTemplate[]) => db.savePrompts(prompts));
  ipcMain.handle('app:copyText', (_ev, text: string) => {
    clipboard.writeText(text);
  });

  ipcMain.handle('mcp:list', () => mcpSync.listUnified());
  ipcMain.handle('mcp:toggle', (_ev, agent: McpTargetAgent, name: string, enable: boolean) =>
    mcpSync.toggleServer(agent, name, enable)
  );
  ipcMain.handle(
    'mcp:upsertSync',
    (_ev, config: McpServerConfig, targets: { claude: boolean; codex: boolean; antigravity: boolean }) =>
      mcpSync.upsertAndSync(config, targets)
  );
  ipcMain.handle('mcp:remove', (_ev, name: string) => mcpSync.removeServerEverywhere(name));

  ipcMain.handle('mount:status', () => configManager.getStatus());
  ipcMain.handle('mount:apply', () => {
    const res = configManager.mountAll();
    broadcastState();
    return res;
  });
  ipcMain.handle('mount:restore', () => {
    const res = configManager.restoreAll();
    broadcastState();
    return res;
  });

  ipcMain.handle('git:glance', (_ev, workspacePath: string) => getGitGlance(workspacePath));
  ipcMain.handle('net:probe', async () => {
    latestProxyHealth = await probeAllEndpoints();
    broadcastState();
    return latestProxyHealth;
  });
  ipcMain.handle('app:openPath', async (_ev, targetPath: string) => {
    await shell.openPath(targetPath);
  });
  ipcMain.on('app:quit', () => app.quit());
}

void app.whenReady().then(async () => {
  // No application menu: its default accelerators (Ctrl+R reload, F11 fullscreen, Ctrl+Shift+I devtools)
  // would otherwise reload or break the transparent floating window. The renderer owns its own shortcuts.
  Menu.setApplicationMenu(null);
  const dataDirOverride = process.env.AGENT_FLYOUT_DATA_DIR;
  db = new AppDatabase(dataDirOverride || undefined);
  orchestrator = new CollectorOrchestrator(db);
  collabStore = new CollabStore(db);
  wakeDispatcher = new WakeDispatcher(collabStore);
  hubServer = new LocalHubServer(db.getDataDir(), orchestrator, collabStore, wakeDispatcher);
  configManager = new ConfigMountManager({ dataDir: db.getDataDir(), appRoot });
  mcpSync = new McpSyncManager(db);
  windowManager = new WindowManager(
    appRoot,
    () => db.getSettings(),
    patch => db.updateSettings(patch)
  );
  windowManager.setContextMenuOpenChecker(() => isContextMenuOpen);
  windowManager.startBridgeEarly();

  windowManager.onWindowsSnapshot(wins => orchestrator.updateHwndWindows(wins));
  windowManager.onModeChange(() => broadcastState());
  orchestrator.onChange(() => broadcastState());
  collabStore.onChange(() => broadcastState());
  nativeTheme.on('updated', () => {
    broadcastState();
  });

  await hubServer.start(isSelfTest ? 0 : 47831);
  registerIpc();
  createWindow();

  if (isSelfTest) {
    mainWindow?.webContents.once('did-finish-load', async () => {
      try {
        await new Promise(r => setTimeout(r, 900));
        const capsuleCount = await mainWindow!.webContents.executeJavaScript(
          'document.querySelectorAll(".capsule-badge").length'
        );

        let edgeCheck: {
          style: string;
          isPopup: boolean;
          rgnKind: number;
          cornerAlpha: number;
          centerAlpha: number;
          semiAlphaPixels: number;
        } | null = null;
        const screenshotDir = process.env.AGENT_FLYOUT_SCREENSHOT_DIR;
        if (screenshotDir) {
          fs.mkdirSync(screenshotDir, { recursive: true });
          const capImg = await mainWindow!.webContents.capturePage();
          fs.writeFileSync(path.join(screenshotDir, 'capsule.png'), capImg.toPNG());

          let winStyleHex = '0x00000000';
          let winIsPopup = false;
          let winRgnKind = -1;
          if (process.platform === 'win32') {
            await windowManager.ensurePopupStyle();
            const hwndBuf = mainWindow!.getNativeWindowHandle();
            const hwndInt = hwndBuf.length >= 8 ? hwndBuf.readBigInt64LE(0).toString() : String(hwndBuf.readUInt32LE(0));
            const psCheck = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EdgeAudit {
  [DllImport("gdi32.dll")] public static extern IntPtr CreateRectRgn(int l, int t, int r, int b);
  [DllImport("user32.dll")] public static extern int GetWindowRgn(IntPtr hwnd, IntPtr hrgn);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int nIndex);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr h);
}
"@
$h = [IntPtr]::new(${hwndInt})
$st = [EdgeAudit]::GetWindowLong($h, -16)
$rgn = [EdgeAudit]::CreateRectRgn(0, 0, 0, 0)
$kind = [EdgeAudit]::GetWindowRgn($h, $rgn)
[void][EdgeAudit]::DeleteObject($rgn)
$isPopup = (($st -band 0x80000000) -ne 0)
@{ style = ("0x{0:X8}" -f $st); isPopup = $isPopup; rgnKind = $kind } | ConvertTo-Json -Compress
`;
            const rawEdge = JSON.parse(
              execFileSync('powershell.exe', ['-NoProfile', '-Command', psCheck], {
                encoding: 'utf8',
                windowsHide: true
              }).trim()
            ) as { style: string; isPopup: boolean; rgnKind: number };
            winStyleHex = rawEdge.style;
            winIsPopup = rawEdge.isPopup;
            winRgnKind = rawEdge.rgnKind;
          }

          const buildRichPreview = (themeMode: 'light' | 'dark') => {
            const preview = buildFullState();
            const now = Date.now();
            const days7 = Array.from({ length: 7 }, (_, i) => ({
              date: `2026-11-${23 + i}`,
              inputTokens: (i + 1) * 350_000,
              cachedInputTokens: (i + 1) * 900_000,
              outputTokens: (i + 1) * 85_000,
              totalTokens: [2.1, 4.6, 3.2, 6.8, 5.4, 8.9, 7.3][i] * 1_000_000,
              costUsd: [1.4, 3.1, 2.2, 4.5, 3.8, 6.2, 5.1][i]
            }));
            preview.settings = {
              ...preview.settings,
              theme: themeMode,
              showDshBadge: true,
              enabledAgents: { claude: true, codex: true, antigravity: true, dsh: true }
            };
            preview.snapshots = {
              ...preview.snapshots,
              claude: {
                ...preview.snapshots.claude,
                planLabel: 'Pro OAuth',
                bottleneckPercent: 37,
                activityState: 'running',
                dataSource: 'official',
                lastUpdatedMs: now,
                todayStats: days7[6],
                sevenDayStats: days7,
                sevenDayTotalTokens: days7.reduce((a, b) => a + b.totalTokens, 0),
                sevenDayTotalCostUsd: 26.3,
                windows: [
                  {
                    id: 'claude-5h',
                    label: '5h额度',
                    windowMinutes: 300,
                    remainingPercent: 37,
                    usedPercent: 63,
                    resetsAtMs: now + 95 * 60_000,
                    source: 'official'
                  },
                  {
                    id: 'claude-7d',
                    label: '7天额度',
                    windowMinutes: 10080,
                    remainingPercent: 52,
                    usedPercent: 48,
                    resetsAtMs: now + 3 * 86400_000,
                    source: 'official'
                  }
                ]
              },
              codex: {
                ...preview.snapshots.codex,
                planLabel: 'Plus',
                bottleneckPercent: 89,
                activityState: 'idle',
                dataSource: 'official',
                lastUpdatedMs: now,
                todayStats: { ...days7[5], totalTokens: 3_420_000 },
                sevenDayStats: days7.map(d => ({ ...d, totalTokens: Math.round(d.totalTokens * 0.65) })),
                sevenDayTotalTokens: 19_800_000,
                sevenDayTotalCostUsd: 14.2,
                windows: [
                  {
                    id: 'codex-primary-10080',
                    label: '7天额度',
                    windowMinutes: 10080,
                    remainingPercent: 89,
                    usedPercent: 11,
                    resetsAtMs: now + 5 * 86400_000,
                    source: 'official'
                  }
                ]
              },
              antigravity: {
                ...preview.snapshots.antigravity,
                planLabel: 'Pro',
                bottleneckPercent: 24,
                activityState: 'waiting_approval',
                dataSource: 'official',
                lastUpdatedMs: now,
                todayStats: { ...days7[6], totalTokens: 29_100_000 },
                sevenDayStats: days7.map(d => ({ ...d, totalTokens: d.totalTokens * 3 })),
                sevenDayTotalTokens: 118_590_000,
                sevenDayTotalCostUsd: 42.8,
                windows: [
                  {
                    id: 'agy-0-gemini-5h',
                    label: 'Gemini Models (5h)',
                    windowMinutes: 300,
                    remainingPercent: 24,
                    usedPercent: 76,
                    resetsAtMs: now + 130 * 60_000,
                    source: 'official'
                  },
                  {
                    id: 'agy-1-3p-weekly',
                    label: 'Claude and GPT models (7天)',
                    windowMinutes: 10080,
                    remainingPercent: 50,
                    usedPercent: 50,
                    resetsAtMs: now + 2 * 86400_000,
                    source: 'official'
                  }
                ]
              },
              dsh: {
                ...preview.snapshots.dsh,
                enabled: true,
                planLabel: 'DeepSeek',
                bottleneckPercent: 12,
                activityState: 'idle',
                dataSource: 'local_estimate',
                lastUpdatedMs: now,
                balanceCny: 6.1,
                balanceCeilingCny: 50,
                windows: [
                  {
                    id: 'dsh-balance',
                    label: '余额 ¥6.10',
                    windowMinutes: null,
                    remainingPercent: 12,
                    usedPercent: 88,
                    resetsAtMs: null,
                    source: 'local_estimate'
                  }
                ]
              }
            };
            preview.sessions = [
              {
                id: 'demo-agy',
                agent: 'antigravity',
                title: 'agent-flyout',
                workspacePath: appRoot,
                status: 'running',
                updatedAtMs: now,
                detail: '正在重构桌面悬浮窗界面'
              }
            ];
            return preview;
          };

          mainWindow!.webContents.send('app:stateUpdated', buildRichPreview('light'));
          await new Promise(r => setTimeout(r, 1000));
          const svgCount = await mainWindow!.webContents.executeJavaScript(
            'document.querySelectorAll(".capsule-pill svg").length'
          );
          if (typeof svgCount !== 'number' || svgCount < 8) {
            throw new Error(`Expected >= 8 capsule SVGs (rings + brand icons), got ${svgCount}`);
          }
          const popImg = await mainWindow!.webContents.capturePage();
          const popPngPath = path.join(screenshotDir, 'capsule-populated.png');
          fs.writeFileSync(popPngPath, popImg.toPNG());

          const popSize = popImg.getSize();
          const popBmp = popImg.toBitmap();
          const cornerAlpha = popBmp[3] ?? -1;
          const centerOffset = (Math.floor(popSize.height / 2) * popSize.width + Math.floor(popSize.width / 2)) * 4;
          const centerAlpha = popBmp[centerOffset + 3] ?? -1;
          let semiAlphaPixels = 0;
          for (let i = 3; i < popBmp.length; i += 4) {
            const a = popBmp[i];
            if (a > 0 && a < 255) semiAlphaPixels++;
          }
          edgeCheck = {
            style: winStyleHex,
            isPopup: winIsPopup,
            rgnKind: winRgnKind,
            cornerAlpha,
            centerAlpha,
            semiAlphaPixels
          };

          if (process.platform === 'win32') {
            const wallOutPath = path.join(screenshotDir, 'capsule-on-wallpaper.png');
            const psComposite = `
Add-Type -AssemblyName System.Drawing
$fg = [System.Drawing.Bitmap]::new('${popPngPath.replace(/'/g, "''")}')
$bg = New-Object System.Drawing.Bitmap(($fg.Width + 24), ($fg.Height + 24), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bg)
$g.Clear([System.Drawing.Color]::FromArgb(255, 123, 176, 209))
$g.DrawImage($fg, 12, 12, $fg.Width, $fg.Height)
$g.Dispose()
$fg.Dispose()
$bg.Save('${wallOutPath.replace(/'/g, "''")}')
$bg.Dispose()
`;
            execFileSync('powershell.exe', ['-NoProfile', '-Command', psComposite], { windowsHide: true });
          }
        }

        windowManager.setMode('flyout');
        broadcastState();
        await new Promise(r => setTimeout(r, 450));
        const tabLabels = await mainWindow!.webContents.executeJavaScript(
          'Array.from(document.querySelectorAll(".flyout-tabs .tab-btn")).map(el => el.textContent)'
        );
        const bodyTextLen = await mainWindow!.webContents.executeJavaScript(
          '(document.querySelector(".flyout-body")?.textContent || "").length'
        );

        if (screenshotDir) {
          db.updateSettings({ theme: 'light' });
          const lightPreview = {
            ...buildFullState(),
            settings: { ...db.getSettings(), theme: 'light' as const },
            windowMode: 'flyout' as const
          };
          mainWindow!.webContents.send('app:stateUpdated', lightPreview);
          // Populate overview cards in light screenshot with rich telemetry
          await new Promise(r => setTimeout(r, 150));
          const now = Date.now();
          const days7 = [2.1, 4.6, 3.2, 6.8, 5.4, 8.9, 7.3].map((m, i) => ({
            date: `2026-11-${23 + i}`,
            inputTokens: Math.round(m * 300_000),
            cachedInputTokens: Math.round(m * 500_000),
            outputTokens: Math.round(m * 100_000),
            totalTokens: Math.round(m * 1_000_000),
            costUsd: Number((m * 0.65).toFixed(2))
          }));
          lightPreview.snapshots = {
            ...lightPreview.snapshots,
            claude: {
              ...lightPreview.snapshots.claude,
              planLabel: 'Pro OAuth',
              bottleneckPercent: 37,
              activityState: 'running',
              dataSource: 'official',
              lastUpdatedMs: now,
              todayStats: days7[6],
              sevenDayStats: days7,
              sevenDayTotalTokens: days7.reduce((a, b) => a + b.totalTokens, 0),
              sevenDayTotalCostUsd: 24.9,
              windows: [
                { id: 'c-5h', label: '5h额度', windowMinutes: 300, remainingPercent: 37, usedPercent: 63, resetsAtMs: now + 5_400_000, source: 'official' },
                { id: 'c-7d', label: '7天额度', windowMinutes: 10080, remainingPercent: 52, usedPercent: 48, resetsAtMs: now + 259_200_000, source: 'official' }
              ]
            },
            codex: {
              ...lightPreview.snapshots.codex,
              planLabel: 'Plus',
              bottleneckPercent: 89,
              dataSource: 'official',
              lastUpdatedMs: now,
              todayStats: { ...days7[5], totalTokens: 3_420_000 },
              sevenDayStats: days7,
              sevenDayTotalTokens: 19_800_000,
              sevenDayTotalCostUsd: 14.2,
              windows: [
                { id: 'x-7d', label: '7天额度', windowMinutes: 10080, remainingPercent: 89, usedPercent: 11, resetsAtMs: now + 432_000_000, source: 'official' }
              ]
            },
            antigravity: {
              ...lightPreview.snapshots.antigravity,
              planLabel: 'Pro',
              bottleneckPercent: 24,
              activityState: 'waiting_approval',
              dataSource: 'official',
              lastUpdatedMs: now,
              todayStats: { ...days7[6], totalTokens: 29_100_000 },
              sevenDayStats: days7,
              sevenDayTotalTokens: 118_590_000,
              sevenDayTotalCostUsd: 42.8,
              windows: [
                { id: 'a-5h', label: 'Gemini Models (5h)', windowMinutes: 300, remainingPercent: 24, usedPercent: 76, resetsAtMs: now + 7_200_000, source: 'official' },
                { id: 'a-7d', label: 'Claude & GPT (7天)', windowMinutes: 10080, remainingPercent: 50, usedPercent: 50, resetsAtMs: now + 172_800_000, source: 'official' }
              ]
            }
          };
          lightPreview.sessions = [
            { id: 's-1', agent: 'antigravity', title: 'agent-flyout', workspacePath: appRoot, status: 'running', updatedAtMs: now, detail: '正在运行任务' }
          ];
          mainWindow!.webContents.send('app:stateUpdated', lightPreview);
          await new Promise(r => setTimeout(r, 1000));
          const flyLight = await mainWindow!.webContents.capturePage();
          fs.writeFileSync(path.join(screenshotDir, 'flyout-light.png'), flyLight.toPNG());

          await mainWindow!.webContents.executeJavaScript(
            'document.querySelector(\'.flyout-header button[title="设置与挂载管理"]\')?.click()'
          );
          await new Promise(r => setTimeout(r, 700));
          const settingsCheckCount = await mainWindow!.webContents.executeJavaScript(
            'document.querySelectorAll(".flyout-body input[type=\\"checkbox\\"]").length'
          );
          if (typeof settingsCheckCount !== 'number' || settingsCheckCount < 7) {
            throw new Error(`Expected >= 7 settings checkboxes, got ${settingsCheckCount}`);
          }
          const settingsLight = await mainWindow!.webContents.capturePage();
          fs.writeFileSync(path.join(screenshotDir, 'settings-light.png'), settingsLight.toPNG());

          await mainWindow!.webContents.executeJavaScript(
            'Array.from(document.querySelectorAll(".flyout-body button")).find(b => b.textContent?.includes("返回面板"))?.click()'
          );
          await new Promise(r => setTimeout(r, 150));

          db.updateSettings({ theme: 'dark' });
          mainWindow!.webContents.send('app:stateUpdated', {
            ...lightPreview,
            settings: { ...lightPreview.settings, theme: 'dark' as const }
          });
          await new Promise(r => setTimeout(r, 900));
          const flyDark = await mainWindow!.webContents.capturePage();
          fs.writeFileSync(path.join(screenshotDir, 'flyout-dark.png'), flyDark.toPNG());
        }

        console.log(
          'SELFTEST_OK ' +
            JSON.stringify({
              hubPort: hubServer.getPort(),
              capsuleBadges: capsuleCount,
              tabCount: Array.isArray(tabLabels) ? tabLabels.length : 0,
              tabLabels,
              bodyTextLen,
              edgeCheck
            })
        );
      } catch (err) {
        console.error('SELFTEST_FAIL', err);
        process.exitCode = 1;
      } finally {
        app.quit();
      }
    });
    return;
  }

  tray = new Tray(createTrayIcon());
  tray.setToolTip('Agent Flyout — AI 配额与跨端协作浮窗');
  tray.on('click', () => windowManager.toggleMode());
  tray.on('right-click', () => showTrayOrContextMenu());

  globalShortcut.register('Alt+Shift+A', () => windowManager.toggleMode());
  globalShortcut.register('Alt+Shift+X', () => {
    const next = !db.getSettings().clickThrough;
    db.updateSettings({ clickThrough: next });
    windowManager.applyClickThrough(next);
    broadcastState();
  });

  powerMonitor.on('lock-screen', () => orchestrator.setScreenLocked(true));
  powerMonitor.on('unlock-screen', () => orchestrator.setScreenLocked(false));

  orchestrator.start();
  void probeAllEndpoints().then(h => {
    latestProxyHealth = h;
    broadcastState();
  });
});

app.on('second-instance', () => {
  if (mainWindow) {
    mainWindow.show();
    windowManager.setMode('flyout');
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  windowManager?.stop();
  orchestrator?.stop();
  void hubServer?.stop();
  db?.close();
});
