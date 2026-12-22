import { BrowserWindow, nativeTheme, screen } from 'electron';
import type { Navigate } from '../../shared/contract';
import type { SettingsStore } from '../storage/settings';
import { clampInto, isReachable, placeDeck, type Rect } from './geometry';
import { guard, loadPage, preloadPath } from './pages';

const SIZE = { width: 980, height: 680 };
const MIN = { width: 760, height: 520 };

/** The main window. Created once and hidden instead of closed, so it opens instantly and keeps drafts. */
export class DeckWindow {
  readonly win: BrowserWindow;
  quitting = false;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly settings: SettingsStore,
    private readonly stripBounds: () => Rect
  ) {
    this.win = new BrowserWindow({
      ...SIZE,
      minWidth: MIN.width,
      minHeight: MIN.height,
      title: 'Agent Flyout',
      frame: false,
      show: false,
      fullscreenable: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#141415' : '#ffffff',
      webPreferences: { preload: preloadPath, contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    guard(this.win);
    this.win.webContents.on('did-finish-load', () => this.applyScale());
    this.win.on('close', e => {
      if (this.quitting) return;
      e.preventDefault();
      this.win.hide();
    });
    this.win.on('resize', () => this.remember());
    this.win.on('move', () => this.remember());
    this.applyPinned();
    loadPage(this.win, 'deck');
  }

  private remember(): void {
    if (!this.win.isVisible() || this.win.isMaximized() || this.win.isMinimized()) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      if (!this.win.isDestroyed()) this.settings.update({ deckBounds: this.win.getBounds() });
    }, 500);
  }

  show(to?: Navigate): void {
    if (!this.win.isVisible()) {
      const saved = this.settings.get().deckBounds;
      const strip = this.stripBounds();
      const areas = screen.getAllDisplays().map(d => d.workArea);
      if (saved && isReachable(saved, areas)) {
        this.win.setBounds(clampInto(saved, screen.getDisplayMatching(saved).workArea));
      } else {
        this.win.setBounds(placeDeck(strip, SIZE, screen.getDisplayMatching(strip).workArea));
      }
    }
    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
    if (to) this.win.webContents.send('af:navigate', to);
  }

  hide(): void {
    this.win.hide();
  }

  toggle(): void {
    if (this.win.isVisible() && this.win.isFocused()) this.hide();
    else this.show();
  }

  applyScale(): void {
    this.win.webContents.setZoomFactor(this.settings.get().scale);
  }

  applyPinned(): void {
    this.win.setAlwaysOnTop(this.settings.get().pinned, 'floating');
  }
}
