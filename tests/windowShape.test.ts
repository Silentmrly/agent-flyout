import { describe, expect, it } from 'vitest';
import { buildCapsuleAndAlertShape, buildRoundedRectShape, type ShapeRect } from '../src/shared/shape';

function isPointCovered(rects: ShapeRect[], px: number, py: number): boolean {
  return rects.some(r => px >= r.x && px < r.x + r.width && py >= r.y && py < r.y + r.height);
}

describe('window shape geometry', () => {
  it('excludes rounded corners while covering the pill interior', () => {
    const w = 240;
    const h = 44;
    const rects = buildRoundedRectShape(0, 0, w, h, 22);

    expect(rects.length).toBeGreaterThan(2);
    // All four outer corners must be outside the HRGN
    expect(isPointCovered(rects, 0, 0)).toBe(false);
    expect(isPointCovered(rects, w - 1, 0)).toBe(false);
    expect(isPointCovered(rects, 0, h - 1)).toBe(false);
    expect(isPointCovered(rects, w - 1, h - 1)).toBe(false);

    // Center and vertical spine must be solidly inside
    expect(isPointCovered(rects, Math.floor(w / 2), Math.floor(h / 2))).toBe(true);
    expect(isPointCovered(rects, 0, Math.floor(h / 2))).toBe(true);
    expect(isPointCovered(rects, w - 1, Math.floor(h / 2))).toBe(true);
    expect(isPointCovered(rects, Math.floor(w / 2), 0)).toBe(true);
    expect(isPointCovered(rects, Math.floor(w / 2), h - 1)).toBe(true);
  });

  it('builds flyout rounded rect with non-zero corners clipped', () => {
    const rects = buildRoundedRectShape(0, 0, 440, 620, 12);
    expect(isPointCovered(rects, 0, 0)).toBe(false);
    expect(isPointCovered(rects, 439, 619)).toBe(false);
    expect(isPointCovered(rects, 220, 310)).toBe(true);
  });

  it('leaves the gap between pill and alert bubble empty', () => {
    const rects = buildCapsuleAndAlertShape(260, 220, 44, 248, 86, 6, 8);
    // Pill interior
    expect(isPointCovered(rects, 130, 22)).toBe(true);
    // Pill top-left outer corner (within winW, outside pillX..pillX+pillW)
    expect(isPointCovered(rects, 20, 0)).toBe(false);
    // Gap scanline y = 44..49 must be completely clipped out
    for (let gy = 44; gy < 50; gy++) {
      expect(isPointCovered(rects, 130, gy)).toBe(false);
    }
    // Alert interior y = 50 + 43 = 93
    expect(isPointCovered(rects, 130, 93)).toBe(true);
    // Alert corner (alertX = 6, alertY = 50)
    expect(isPointCovered(rects, 6, 50)).toBe(false);
  });
});
