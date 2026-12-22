import { BrowserWindow, screen } from 'electron';
import type { DockSide } from '../../shared/domain';
import { ChangeEmitter } from '../emitter';
import type { SettingsStore } from '../storage/settings';
import { opensUpwards, placeStrip, snapSide, type Point, type Rect, type StripSize } from './geometry';
import type { Win32Bridge } from './win32Bridge';
import { guard, loadPage, preloadPath } from './pages';

const FOLD_AFTER_MS = 450;

/** The always-visible strip. Docked to a screen edge it folds into a narrow tab that still shows the levels. */
export class StripWindow extends ChangeEmitter {
  readonly win: BrowserWindow;
  private anchor: Point;
  private size: StripSize = { width: 300, height: 48, barHeight: 48 };
  private hovered = false;
  private busy = false;
  private unfolded = false;
  private foldTimer: NodeJS.Timeout | null = null;
  private drag: { grab: Point; size: { width: number; height: number } } | null = null;
  private hiddenByFullscreen = false;

  constructor(
    private readonly settings: SettingsStore,
    private readonly bridge: Win32Bridge
  ) {
    super();
    const area = screen.getPrimaryDisplay().workArea;
    this.anchor = settings.get().capsulePosition ?? { x: area.x + area.width - 340, y: area.y + 72 };

    this.win = new BrowserWindow({
      ...this.bounds(),
      title: '',
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: { preload: preloadPath, contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    guard(this.win);
    this.win.on('page-title-updated', e => e.preventDefault());
    this.win.setAlwaysOnTop(true, 'screen-saver');
    this.win.setVisibleOnAllWorkspaces(true);
    this.win.webContents.on('did-finish-load', () => this.applyScale());
    this.win.once('ready-to-show', async () => {
      await bridge.makePopup(this.win.getNativeWindowHandle());
      this.applyClickThrough();
      if (!this.hiddenByFullscreen) this.win.showInactive();
      // Showing the window restores part of the native style.
      void bridge.makePopup(this.win.getNativeWindowHandle());
    });
    screen.on('display-metrics-changed', () => this.apply());
    screen.on('display-removed', () => this.apply());
    loadPage(this.win, 'strip');
  }

  /* --------------------------------------------------------------- state */

  private get side(): DockSide {
    const s = this.settings.get();
    return s.edgeDockEnabled && !this.drag ? s.edgeDocked : 'none';
  }

  get form(): 'bar' | 'tab' {
    return this.side !== 'none' && !this.unfolded && !this.busy ? 'tab' : 'bar';
  }

  view(): { form: 'bar' | 'tab'; side: DockSide; popupAbove: boolean } {
    return { form: this.form, side: this.side, popupAbove: this.side !== 'top' && opensUpwards(this.anchor, this.area()) };
  }

  /** While something needs attention the strip stays unfolded. */
  setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.changed();
  }

  setHover(over: boolean): void {
    this.hovered = over;
    if (this.foldTimer) clearTimeout(this.foldTimer);
    this.foldTimer = null;
    if (over) this.setUnfolded(true);
    else this.foldTimer = setTimeout(() => !this.hovered && !this.drag && this.setUnfolded(false), FOLD_AFTER_MS);
  }

  private setUnfolded(flag: boolean): void {
    if (this.unfolded === flag) return;
    this.unfolded = flag;
    if (this.side !== 'none') this.changed();
  }

  /* ----------------------------------------------------------- placement */

  private area(): Rect {
    return screen.getDisplayNearestPoint(this.anchor).workArea;
  }

  private bounds(): Rect {
    const { scale } = this.settings.get();
    const s = this.size;
    return placeStrip(
      this.anchor,
      { width: s.width * scale, height: s.height * scale, barHeight: s.barHeight * scale },
      this.area(),
      this.side
    );
  }

  apply(): void {
    if (!this.win.isDestroyed() && !this.drag) this.win.setBounds(this.bounds());
  }

  /** The page measures itself; the window follows. */
  setSize(size: StripSize): void {
    if (![size.width, size.height, size.barHeight].every(n => Number.isFinite(n) && n > 0 && n < 2000)) return;
    this.size = size;
    this.apply();
  }

  applyScale(): void {
    this.win.webContents.setZoomFactor(this.settings.get().scale);
    this.apply();
  }

  applyClickThrough(): void {
    this.win.setIgnoreMouseEvents(this.settings.get().clickThrough, { forward: true });
  }

  setFullscreenHidden(hidden: boolean): void {
    if (this.hiddenByFullscreen === hidden || this.win.isDestroyed()) return;
    this.hiddenByFullscreen = hidden;
    if (hidden) this.win.hide();
    else this.win.showInactive();
  }

  /* ---------------------------------------------------------------- drag */

  /**
   * Follows the real cursor instead of summing up pointer deltas, and keeps the size it started with:
   * under fractional scaling Windows re-rounds the size on every move and the strip would creep.
   */
  dragStart(): void {
    const cursor = screen.getCursorScreenPoint();
    const b = this.win.getBounds();
    this.drag = { grab: { x: cursor.x - b.x, y: cursor.y - b.y }, size: { width: b.width, height: b.height } };
  }

  dragMove(): void {
    if (!this.drag) return;
    const cursor = screen.getCursorScreenPoint();
    const { grab, size } = this.drag;
    this.win.setBounds({ x: cursor.x - grab.x, y: cursor.y - grab.y, ...size });
  }

  dragEnd(): void {
    if (!this.drag) return;
    const b = this.win.getBounds();
    this.drag = null;
    const { workArea } = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    const above = this.view().popupAbove ? b.height - this.size.barHeight * this.settings.get().scale : 0;
    this.anchor = { x: b.x, y: Math.round(b.y + above) };
    this.settings.update({
      capsulePosition: this.anchor,
      edgeDocked: this.settings.get().edgeDockEnabled ? snapSide(b, workArea) : 'none'
    });
    this.unfolded = true;
    this.apply();
    this.changed();
  }
}
