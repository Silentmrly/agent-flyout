import { BrowserWindow, screen } from 'electron';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AppSettings, HwndWindowEntry } from '../shared/types';
import { getVisibleAgentIds } from '../shared/quotaRings';

export type WindowMode = 'capsule' | 'flyout';

export class WindowManager {
  private win: BrowserWindow | null = null;
  private mode: WindowMode = 'capsule';
  private dockedSide: AppSettings['edgeDocked'] = 'none';
  private peeked = false;
  private isHovered = false;
  private hiddenByFullscreen = false;
  private bridgeTimer: NodeJS.Timeout | null = null;
  private blurTimer: NodeJS.Timeout | null = null;
  private dockCollapseTimer: NodeJS.Timeout | null = null;
  private lastAnchor = { x: 1120, y: 120 };
  private capsuleLayout: { pillW: number; pillH: number; alertW: number; alertH: number } | null = null;
  private hasActiveAlert = false;

  private bridgeProc: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private bridgeRl: readline.Interface | null = null;
  private bridgeSeq = 0;
  private bridgePending: Map<number, { resolve: (val: unknown) => void; timer: NodeJS.Timeout }> = new Map();
  private stopping = false;

  private onSnapshotCallback: ((windows: HwndWindowEntry[]) => void) | null = null;
  private onModeChangeCallback: ((mode: WindowMode) => void) | null = null;
  private isContextMenuOpenFn: () => boolean = () => false;

  constructor(
    private readonly appRoot: string,
    private getSettings: () => AppSettings,
    private updateSettings: (patch: Partial<AppSettings>) => AppSettings
  ) {}

  setContextMenuOpenChecker(fn: () => boolean): void {
    this.isContextMenuOpenFn = fn;
  }

  attachWindow(win: BrowserWindow): void {
    this.win = win;
    const settings = this.getSettings();
    const wa = screen.getPrimaryDisplay().workArea;

    if (settings.capsulePosition) {
      this.lastAnchor = {
        x: Math.max(wa.x, Math.min(wa.x + wa.width - 260, settings.capsulePosition.x)),
        y: Math.max(wa.y, Math.min(wa.y + wa.height - 60, settings.capsulePosition.y))
      };
    } else {
      this.lastAnchor = {
        x: wa.x + wa.width - 276,
        y: wa.y + 84
      };
    }
    this.dockedSide = settings.edgeDockEnabled ? settings.edgeDocked || 'none' : 'none';
    this.peeked = this.dockedSide === 'none';

    const applyInitialZoom = () => {
      const scale = this.getClampedScale();
      try {
        win.webContents.setZoomFactor(scale);
      } catch {
        // ignore
      }
    };
    win.webContents.on('did-finish-load', applyInitialZoom);
    applyInitialZoom();

    try {
      win.setShape([]);
    } catch {
      // ignore
    }
    this.applyBounds();

    win.on('blur', () => {
      if (this.mode !== 'flyout') return;
      if (this.getSettings().pinned || this.isContextMenuOpenFn()) return;
      if (this.blurTimer) clearTimeout(this.blurTimer);
      this.blurTimer = setTimeout(() => {
        if (this.win && !this.win.isFocused() && !this.getSettings().pinned && !this.isContextMenuOpenFn()) {
          this.setMode('capsule');
        }
      }, 180);
    });

    this.startWin32BridgeDaemon();
  }

  onWindowsSnapshot(cb: (windows: HwndWindowEntry[]) => void): void {
    this.onSnapshotCallback = cb;
  }

  onModeChange(cb: (mode: WindowMode) => void): void {
    this.onModeChangeCallback = cb;
  }

  getMode(): WindowMode {
    return this.mode;
  }

  private getClampedScale(): number {
    return Math.max(0.7, Math.min(1.8, this.getSettings().scale || 1));
  }

  private getScaledSize(baseW: number, baseH: number): { width: number; height: number } {
    const scale = this.getClampedScale();
    return {
      width: Math.ceil(baseW * scale),
      height: Math.ceil(baseH * scale)
    };
  }

  private getCapsuleLayoutScaled(): {
    width: number;
    height: number;
    pillW: number;
    pillH: number;
    alertW: number;
    alertH: number;
    gap: number;
    scale: number;
  } {
    const scale = this.getClampedScale();
    const layout = this.capsuleLayout;
    const visibleCount = getVisibleAgentIds(this.getSettings()).length;
    const defaultPillW = Math.max(94, visibleCount * 82 + 26);
    const basePillW = layout ? Math.max(74, layout.pillW) : defaultPillW;
    const basePillH = layout ? Math.max(38, layout.pillH) : 48;
    const baseAlertW = this.hasActiveAlert ? (layout && layout.alertW > 0 ? layout.alertW : 248) : 0;
    const baseAlertH = this.hasActiveAlert ? (layout && layout.alertH > 0 ? layout.alertH : 88) : 0;

    const pillW = Math.ceil(basePillW * scale);
    const pillH = Math.ceil(basePillH * scale);
    const alertW = baseAlertW > 0 ? Math.ceil(baseAlertW * scale) : 0;
    const alertH = baseAlertH > 0 ? Math.ceil(baseAlertH * scale) : 0;
    const gap = Math.round(6 * scale);
    const width = Math.max(pillW, alertW);
    const height = alertH > 0 ? pillH + gap + alertH : pillH;
    return { width, height, pillW, pillH, alertW, alertH, gap, scale };
  }

  private getFlyoutDimensions(): { width: number; height: number } {
    return this.getScaledSize(440, 620);
  }

  reportCapsuleLayout(pillWidth: number, pillHeight: number, alertWidth: number, alertHeight: number): void {
    if (!Number.isFinite(pillWidth) || !Number.isFinite(pillHeight) || pillWidth <= 0 || pillHeight <= 0) return;
    const next = {
      pillW: Math.ceil(pillWidth),
      pillH: Math.ceil(pillHeight),
      alertW: Number.isFinite(alertWidth) && alertWidth > 0 ? Math.ceil(alertWidth) : 0,
      alertH: Number.isFinite(alertHeight) && alertHeight > 0 ? Math.ceil(alertHeight) : 0
    };
    const prev = this.capsuleLayout;
    if (
      prev &&
      Math.abs(prev.pillW - next.pillW) <= 1 &&
      Math.abs(prev.pillH - next.pillH) <= 1 &&
      Math.abs(prev.alertW - next.alertW) <= 1 &&
      Math.abs(prev.alertH - next.alertH) <= 1
    ) {
      return;
    }
    this.capsuleLayout = next;
    if (this.mode === 'capsule') {
      this.applyBounds();
    }
  }

  setHasActiveAlert(flag: boolean): void {
    if (this.hasActiveAlert === flag) return;
    this.hasActiveAlert = flag;
    if (!flag && this.capsuleLayout) {
      this.capsuleLayout = { ...this.capsuleLayout, alertW: 0, alertH: 0 };
    }
    if (this.mode === 'capsule') {
      this.applyBounds();
    }
  }

  setMode(next: WindowMode): void {
    if (!this.win) return;
    if (this.blurTimer) {
      clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
    if (this.dockCollapseTimer) {
      clearTimeout(this.dockCollapseTimer);
      this.dockCollapseTimer = null;
    }

    this.mode = next;
    this.dragSize = null;
    this.peeked = true;
    this.applyBounds();
    if (next === 'flyout') {
      this.win.show();
      this.win.focus();
    } else if (this.getSettings().edgeDockEnabled && this.dockedSide !== 'none') {
      this.dockCollapseTimer = setTimeout(() => {
        if (this.mode === 'capsule' && this.getSettings().edgeDockEnabled && this.dockedSide !== 'none' && !this.isHovered) {
          this.peeked = false;
          this.applyBounds();
        }
      }, 700);
    }
    this.onModeChangeCallback?.(next);
  }

  toggleMode(): WindowMode {
    const next: WindowMode = this.mode === 'capsule' ? 'flyout' : 'capsule';
    this.setMode(next);
    return next;
  }

  setEdgeHover(hovered: boolean): void {
    this.isHovered = hovered;
    if (this.dockCollapseTimer) {
      clearTimeout(this.dockCollapseTimer);
      this.dockCollapseTimer = null;
    }
    if (!this.getSettings().edgeDockEnabled || this.mode !== 'capsule' || this.dockedSide === 'none') return;
    if (this.peeked === hovered) return;
    this.peeked = hovered;
    this.applyBounds();
  }

  applyEdgeDockSetting(enabled: boolean): void {
    if (this.dockCollapseTimer) {
      clearTimeout(this.dockCollapseTimer);
      this.dockCollapseTimer = null;
    }
    if (!enabled) {
      this.dockedSide = 'none';
      this.peeked = true;
      if (this.getSettings().edgeDocked !== 'none') {
        this.updateSettings({ edgeDocked: 'none' });
      }
    }
    this.applyBounds();
  }

  /** Size locked for the duration of a drag (see moveBy). */
  private dragSize: { width: number; height: number } | null = null;

  private getExpectedSize(): { width: number; height: number } {
    if (this.mode === 'flyout') return this.getFlyoutDimensions();
    const { width, height } = this.getCapsuleLayoutScaled();
    return { width, height };
  }

  moveBy(dx: number, dy: number): void {
    if (!this.win) return;
    // Lock the size at drag start and move with setBounds. setPosition() on a transparent,
    // resizable window under fractional DPI re-rounds the size on every call, so the
    // capsule/flyout visibly grew and shrank by a pixel or two while being dragged.
    if (!this.dragSize) this.dragSize = this.getExpectedSize();
    const [curX, curY] = this.win.getPosition();
    const nx = curX + dx;
    const ny = curY + dy;
    this.lastAnchor = { x: nx, y: ny };
    this.dockedSide = 'none';
    this.win.setBounds({
      x: Math.round(nx),
      y: Math.round(ny),
      width: this.dragSize.width,
      height: this.dragSize.height
    });
  }

  commitDragEnd(): void {
    this.dragSize = null;
    if (!this.win) return;
    const [curX, curY] = this.win.getPosition();
    const [curW] = this.win.getSize();
    const display = screen.getDisplayNearestPoint({ x: curX, y: curY });
    const wa = display.workArea;

    let docked: AppSettings['edgeDocked'] = 'none';
    let finalX = Math.max(wa.x, Math.min(wa.x + wa.width - curW, curX));
    let finalY = Math.max(wa.y, Math.min(wa.y + wa.height - 60, curY));

    if (this.mode === 'capsule' && this.getSettings().edgeDockEnabled) {
      if (curX <= wa.x + 12) {
        docked = 'left';
        finalX = wa.x;
      } else if (curX + curW >= wa.x + wa.width - 12) {
        docked = 'right';
        finalX = wa.x + wa.width - curW;
      } else if (curY <= wa.y + 12) {
        docked = 'top';
        finalY = wa.y;
      }
    }

    this.dockedSide = docked;
    this.peeked = true;
    this.lastAnchor = { x: finalX, y: finalY };
    this.updateSettings({
      capsulePosition: { x: finalX, y: finalY },
      edgeDocked: docked
    });
    this.applyBounds();
  }

  applyScale(): void {
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.webContents.setZoomFactor(this.getClampedScale());
      } catch {
        // ignore
      }
    }
    this.applyBounds();
  }

  applyClickThrough(enabled: boolean): void {
    if (!this.win) return;
    if (enabled) {
      if (this.mode === 'flyout') {
        this.setMode('capsule');
      }
      this.win.setIgnoreMouseEvents(true, { forward: true });
    } else {
      this.win.setIgnoreMouseEvents(false);
    }
  }

  applyBounds(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const display = screen.getDisplayNearestPoint(this.lastAnchor);
    const wa = display.workArea;

    if (this.mode === 'flyout') {
      const { width, height } = this.getFlyoutDimensions();
      const x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - width - 8, this.lastAnchor.x));
      const y = Math.max(wa.y + 8, Math.min(wa.y + wa.height - height - 8, this.lastAnchor.y));
      this.win.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
      return;
    }

    const { width, height } = this.getCapsuleLayoutScaled();
    if (this.dragSize) this.dragSize = { width, height };
    let x = Math.max(wa.x, Math.min(wa.x + wa.width - width, this.lastAnchor.x));
    let y = Math.max(wa.y, Math.min(wa.y + wa.height - height, this.lastAnchor.y));

    const effectiveDock = this.getSettings().edgeDockEnabled ? this.dockedSide : 'none';
    if (effectiveDock === 'left') {
      x = this.peeked || this.hasActiveAlert ? wa.x : wa.x - width + 18;
    } else if (effectiveDock === 'right') {
      x = this.peeked || this.hasActiveAlert ? wa.x + wa.width - width : wa.x + wa.width - 18;
    } else if (effectiveDock === 'top') {
      y = this.peeked || this.hasActiveAlert ? wa.y : wa.y - height + 14;
    }

    this.win.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
  }

  private spawnBridgeDaemon(): void {
    if (process.platform !== 'win32' || this.stopping) return;
    const scriptPath = path.join(this.appRoot, 'scripts', 'win32-bridge.ps1');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Action', 'daemon', '-OwnPid', String(process.pid)],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
    );
    this.bridgeProc = child;

    const rl = readline.createInterface({ input: child.stdout });
    this.bridgeRl = rl;
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as { id?: number; data?: unknown };
        if (typeof msg.id === 'number' && this.bridgePending.has(msg.id)) {
          const item = this.bridgePending.get(msg.id)!;
          this.bridgePending.delete(msg.id);
          clearTimeout(item.timer);
          item.resolve(msg.data ?? null);
        }
      } catch {
        // ignore malformed bridge output
      }
    });

    child.on('exit', () => {
      if (this.bridgeProc === child) {
        this.bridgeProc = null;
        this.bridgeRl?.close();
        this.bridgeRl = null;
      }
      for (const [, pending] of this.bridgePending) {
        clearTimeout(pending.timer);
        pending.resolve(null);
      }
      this.bridgePending.clear();
      if (!this.stopping) {
        setTimeout(() => this.spawnBridgeDaemon(), 2000);
      }
    });
  }

  startBridgeEarly(): void {
    this.startWin32BridgeDaemon();
  }

  async ensurePopupStyle(): Promise<string | null> {
    if (process.platform !== 'win32' || !this.win || this.win.isDestroyed()) return null;
    if (!this.bridgeProc) this.startWin32BridgeDaemon();
    const hwndBuf = this.win.getNativeWindowHandle();
    const hwndStr = hwndBuf.length >= 8 ? hwndBuf.readBigInt64LE(0).toString() : String(hwndBuf.readUInt32LE(0));
    // Wait briefly for bridge stdin if just spawned
    for (let i = 0; i < 15 && (!this.bridgeProc || this.bridgeProc.killed); i++) {
      await new Promise(r => setTimeout(r, 40));
    }
    const res = (await this.sendBridgeCommand('makePopup', hwndStr)) as { ok?: boolean; style?: string } | null;
    return res?.style ?? null;
  }

  private sendBridgeCommand(action: 'snapshot' | 'focus' | 'makePopup', hwnd?: string): Promise<unknown> {
    if (process.platform !== 'win32' || !this.bridgeProc || this.bridgeProc.killed || !this.bridgeProc.stdin.writable) {
      return Promise.resolve(null);
    }
    const id = ++this.bridgeSeq;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (this.bridgePending.has(id)) {
          this.bridgePending.delete(id);
          resolve(null);
        }
      }, 4500);
      this.bridgePending.set(id, { resolve, timer });
      try {
        this.bridgeProc!.stdin.write(JSON.stringify({ id, action, hwnd: hwnd || '' }) + '\n');
      } catch {
        clearTimeout(timer);
        this.bridgePending.delete(id);
        resolve(null);
      }
    });
  }

  private startWin32BridgeDaemon(): void {
    if (process.platform !== 'win32' || this.bridgeProc) return;
    this.spawnBridgeDaemon();

    const poll = async () => {
      const raw = (await this.sendBridgeCommand('snapshot')) as {
        fullscreen?: boolean;
        windows?: Array<{ hwnd: string; pid: number; processName: string; title: string }>;
      } | null;
      if (!raw || typeof raw !== 'object') return;

      const shouldHide = Boolean(raw.fullscreen) && this.getSettings().fullscreenAutoHide;
      if (this.win && !this.win.isDestroyed()) {
        if (shouldHide && !this.hiddenByFullscreen) {
          this.hiddenByFullscreen = true;
          this.win.hide();
        } else if (!shouldHide && this.hiddenByFullscreen) {
          this.hiddenByFullscreen = false;
          this.win.showInactive();
        }
      }

      if (Array.isArray(raw.windows)) {
        const mapped: HwndWindowEntry[] = raw.windows.map(w => {
          const lowP = w.processName.toLowerCase();
          const lowT = w.title.toLowerCase();
          let agentHint: HwndWindowEntry['agentHint'];
          if (lowP.includes('claude') || lowT.includes('claude')) agentHint = 'claude';
          else if (lowP.includes('codex') || lowT.includes('codex')) agentHint = 'codex';
          else if (lowP.includes('antigravity') || lowT.includes('antigravity')) agentHint = 'antigravity';
          else if (lowP.includes('windowsterminal')) agentHint = 'terminal';
          else if (lowP.includes('code')) agentHint = 'vscode';
          return {
            hwnd: w.hwnd,
            pid: w.pid,
            processName: w.processName,
            title: w.title,
            agentHint
          };
        });
        this.onSnapshotCallback?.(mapped);
      }
    };

    setTimeout(() => void poll(), 400);
    this.bridgeTimer = setInterval(() => void poll(), 2500);
  }

  async focusHwnd(hwnd: string): Promise<boolean> {
    if (process.platform !== 'win32' || !/^\d+$/.test(hwnd)) return false;
    const res = (await this.sendBridgeCommand('focus', hwnd)) as { ok?: boolean } | null;
    return Boolean(res?.ok);
  }

  stop(): void {
    this.stopping = true;
    if (this.bridgeTimer) clearInterval(this.bridgeTimer);
    if (this.blurTimer) clearTimeout(this.blurTimer);
    if (this.dockCollapseTimer) clearTimeout(this.dockCollapseTimer);
    this.bridgeRl?.close();
    try {
      this.bridgeProc?.kill();
    } catch {
      // ignore
    }
    this.bridgeProc = null;
  }
}
