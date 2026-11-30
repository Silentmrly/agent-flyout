export interface ShapeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Computes scanline rectangles approximating a rounded rectangle for Win32
 * BrowserWindow.setShape(rects), avoiding transparent window GDI artifacts.
 */
export function buildRoundedRectShape(
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): ShapeRect[] {
  const rx = Math.round(x);
  const ry = Math.round(y);
  const w = Math.max(0, Math.round(width));
  const h = Math.max(0, Math.round(height));
  if (w === 0 || h === 0) return [];

  const r = Math.max(0, Math.min(Math.round(radius), Math.floor(w / 2), Math.floor(h / 2)));
  if (r === 0) {
    return [{ x: rx, y: ry, width: w, height: h }];
  }

  const topRects: ShapeRect[] = [];
  const bottomRects: ShapeRect[] = [];

  for (let dy = 0; dy < r; dy++) {
    const distY = r - (dy + 0.5);
    const chordX = Math.sqrt(Math.max(0, r * r - distY * distY));
    const inset = Math.max(0, Math.floor(r - chordX));
    const rowWidth = w - inset * 2;
    if (rowWidth <= 0) continue;

    topRects.push({
      x: rx + inset,
      y: ry + dy,
      width: rowWidth,
      height: 1,
    });
    bottomRects.push({
      x: rx + inset,
      y: ry + h - 1 - dy,
      width: rowWidth,
      height: 1,
    });
  }

  const rects: ShapeRect[] = [...topRects];
  const midHeight = h - 2 * r;
  if (midHeight > 0) {
    rects.push({
      x: rx,
      y: ry + r,
      width: w,
      height: midHeight,
    });
  }
  for (let i = bottomRects.length - 1; i >= 0; i--) {
    rects.push(bottomRects[i]);
  }
  return rects;
}

/**
 * Computes combined window shape for the centered capsule pill and optional
 * centered alert bubble below it, leaving the gap between them clipped out.
 */
export function buildCapsuleAndAlertShape(
  winW: number,
  pillW: number,
  pillH: number,
  alertW: number,
  alertH: number,
  gap: number,
  alertRadius = 8,
): ShapeRect[] {
  const safeWinW = Math.max(Math.round(winW), Math.round(pillW), Math.round(alertW));
  const safePillW = Math.max(0, Math.round(pillW));
  const safePillH = Math.max(0, Math.round(pillH));
  const pillX = Math.max(0, Math.floor((safeWinW - safePillW) / 2));
  const rects = buildRoundedRectShape(pillX, 0, safePillW, safePillH, Math.floor(safePillH / 2));

  const safeAlertW = Math.max(0, Math.round(alertW));
  const safeAlertH = Math.max(0, Math.round(alertH));
  if (safeAlertW > 0 && safeAlertH > 0) {
    const alertX = Math.max(0, Math.floor((safeWinW - safeAlertW) / 2));
    const alertY = safePillH + Math.max(0, Math.round(gap));
    rects.push(...buildRoundedRectShape(alertX, alertY, safeAlertW, safeAlertH, alertRadius));
  }

  return rects;
}
