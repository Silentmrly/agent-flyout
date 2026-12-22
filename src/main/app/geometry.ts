/** Window placement as pure arithmetic, so it can be tested without a screen. All values are in DIP. */
import type { DockSide } from '../../shared/domain';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface StripSize {
  width: number;
  height: number;
  /** Height without the popup. */
  barHeight: number;
}

const SNAP = 14;
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

export function clampInto(rect: Rect, area: Rect): Rect {
  const width = Math.min(rect.width, area.width);
  const height = Math.min(rect.height, area.height);
  return {
    x: Math.round(clamp(rect.x, area.x, area.x + area.width - width)),
    y: Math.round(clamp(rect.y, area.y, area.y + area.height - height)),
    width: Math.round(width),
    height: Math.round(height)
  };
}

/** In the lower half of the screen the popup opens upwards, so the bar itself never moves. */
export function opensUpwards(anchor: Point, area: Rect): boolean {
  return anchor.y > area.y + area.height / 2;
}

/** `anchor` is the top-left corner of the bar. Docked strips stick to their edge whatever their size. */
export function placeStrip(anchor: Point, size: StripSize, area: Rect, side: DockSide): Rect {
  const y = opensUpwards(anchor, area) ? anchor.y - (size.height - size.barHeight) : anchor.y;
  return clampInto(
    {
      x: side === 'left' ? area.x : side === 'right' ? area.x + area.width - size.width : anchor.x,
      y: side === 'top' ? area.y : y,
      width: Math.ceil(size.width),
      height: Math.ceil(size.height)
    },
    area
  );
}

export function snapSide(rect: Rect, area: Rect): DockSide {
  if (rect.x <= area.x + SNAP) return 'left';
  if (rect.x + rect.width >= area.x + area.width - SNAP) return 'right';
  if (rect.y <= area.y + SNAP) return 'top';
  return 'none';
}

/** First opening: beside the strip, on whichever side has room. */
export function placeDeck(strip: Rect, size: { width: number; height: number }, area: Rect): Rect {
  const gap = 10;
  const below = strip.y + strip.height + gap;
  const y = below + size.height <= area.y + area.height ? below : strip.y - gap - size.height;
  return clampInto({ x: strip.x + strip.width / 2 - size.width / 2, y, ...size }, inset(area, 12));
}

const inset = (r: Rect, by: number): Rect => ({
  x: r.x + by,
  y: r.y + by,
  width: r.width - 2 * by,
  height: r.height - 2 * by
});

/** A remembered position is only useful while it is still on a screen. */
export function isReachable(rect: Rect, areas: Rect[]): boolean {
  return areas.some(a => {
    const w = Math.min(rect.x + rect.width, a.x + a.width) - Math.max(rect.x, a.x);
    const h = Math.min(rect.y + 40, a.y + a.height) - Math.max(rect.y, a.y);
    return w >= 120 && h >= 20;
  });
}
