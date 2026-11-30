import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  return {
    BrowserWindow: class {},
    screen: {
      getPrimaryDisplay: () => ({ workArea }),
      getDisplayNearestPoint: () => ({ workArea })
    }
  };
});

import { WindowManager } from '../src/main/windowManager';
import { DEFAULT_SETTINGS } from '../src/main/storage/db';
import type { AppSettings } from '../src/shared/types';

/** Fake window that reproduces Windows fractional-DPI drift: setPosition() nudges the size by 1px. */
function makeFakeWindow() {
  const bounds = { x: 500, y: 200, width: 0, height: 0 };
  let drift = 0;
  const calls = { setPosition: 0, setBounds: 0 };
  const win = {
    isDestroyed: () => false,
    isFocused: () => false,
    getPosition: () => [bounds.x, bounds.y],
    getSize: () => [bounds.width, bounds.height],
    setPosition: (x: number, y: number) => {
      calls.setPosition++;
      bounds.x = x;
      bounds.y = y;
      drift = drift === 0 ? 1 : 0;
      bounds.width += drift ? 1 : -1;
    },
    setBounds: (b: { x: number; y: number; width: number; height: number }) => {
      calls.setBounds++;
      Object.assign(bounds, b);
    },
    setShape: () => {},
    on: () => {},
    show: () => {},
    focus: () => {},
    webContents: { on: () => {}, setZoomFactor: () => {} }
  };
  return { win, bounds, calls };
}

function makeManager(patch: Partial<AppSettings> = {}) {
  let settings: AppSettings = { ...DEFAULT_SETTINGS, edgeDockEnabled: true, scale: 1.25, ...patch };
  const wm = new WindowManager(
    process.cwd(),
    () => settings,
    p => (settings = { ...settings, ...p })
  );
  // Skip the Win32 bridge daemon in tests.
  (wm as unknown as { startWin32BridgeDaemon: () => void }).startWin32BridgeDaemon = () => {};
  return wm;
}

describe('window drag keeps a constant size', () => {
  it('capsule: every drag step keeps width/height identical (no setPosition drift)', () => {
    const wm = makeManager();
    const { win, bounds, calls } = makeFakeWindow();
    wm.attachWindow(win as never);
    wm.reportCapsuleLayout(342, 48, 0, 0);
    const start = { width: bounds.width, height: bounds.height };
    expect(start.width).toBeGreaterThan(0);

    for (let i = 0; i < 40; i++) wm.moveBy(i % 2 ? 3 : -2, 1);
    expect({ width: bounds.width, height: bounds.height }).toEqual(start);
    expect(calls.setPosition).toBe(0);

    wm.commitDragEnd();
    expect({ width: bounds.width, height: bounds.height }).toEqual(start);
  });

  it('flyout: header drag keeps the panel size fixed', () => {
    const wm = makeManager();
    const { win, bounds } = makeFakeWindow();
    wm.attachWindow(win as never);
    wm.setMode('flyout');
    const start = { width: bounds.width, height: bounds.height };
    for (let i = 0; i < 25; i++) wm.moveBy(5, -2);
    expect({ width: bounds.width, height: bounds.height }).toEqual(start);
  });

  it('a layout change during a drag updates the locked size instead of snapping back', () => {
    const wm = makeManager();
    const { win, bounds } = makeFakeWindow();
    wm.attachWindow(win as never);
    wm.reportCapsuleLayout(342, 48, 0, 0);
    wm.moveBy(4, 0);
    const before = bounds.width;
    wm.reportCapsuleLayout(260, 48, 0, 0); // e.g. an agent was hidden mid-drag
    wm.moveBy(4, 0);
    expect(bounds.width).toBeLessThan(before);
    const after = bounds.width;
    wm.moveBy(4, 0);
    expect(bounds.width).toBe(after);
  });
});
