/** Draws the app's mark, three fuel tubes, into raw pixels. The tray version shows the real levels. */
export interface Tube {
  /** 0..1 */
  level: number;
  color: string;
}

const SAMPLES = 4;

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function insideRounded(px: number, py: number, x: number, y: number, w: number, h: number, r: number): boolean {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
}

/** Straight-alpha RGBA, `size` × `size`. `plate` paints the rounded background used by the app icon. */
export function drawGauge(size: number, tubes: Tube[], plate: string | null, track: string): Buffer {
  const out = Buffer.alloc(size * size * 4);
  const pad = plate ? 0.23 : 0.06;
  const gap = plate ? 0.075 : 0.11;
  const width = (1 - 2 * pad - gap * (tubes.length - 1)) / tubes.length;
  const height = 1 - 2 * pad;
  const paint = (px: number, py: number): [number, number, number, number] => {
    for (const [i, t] of tubes.entries()) {
      const x = pad + i * (width + gap);
      if (!insideRounded(px, py, x, pad, width, height, width / 2.4)) continue;
      const full = py >= pad + height * (1 - Math.min(1, Math.max(0, t.level)));
      return [...rgb(full ? t.color : track), full || plate ? 255 : 150];
    }
    return plate && insideRounded(px, py, 0, 0, 1, 1, 0.23) ? [...rgb(plate), 255] : [0, 0, 0, 0];
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0];
      for (let s = 0; s < SAMPLES * SAMPLES; s++) {
        const [r, g, b, a] = paint(
          (x + ((s % SAMPLES) + 0.5) / SAMPLES) / size,
          (y + (Math.floor(s / SAMPLES) + 0.5) / SAMPLES) / size
        );
        sum[0] += r * a;
        sum[1] += g * a;
        sum[2] += b * a;
        sum[3] += a;
      }
      const i = (y * size + x) * 4;
      if (sum[3] > 0) for (let c = 0; c < 3; c++) out[i + c] = Math.round(sum[c] / sum[3]);
      out[i + 3] = Math.round(sum[3] / (SAMPLES * SAMPLES));
    }
  }
  return out;
}

/** Electron wants premultiplied BGRA. */
export function toBgra(rgba: Buffer): Buffer {
  const out = Buffer.alloc(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] / 255;
    out[i] = Math.round(rgba[i + 2] * a);
    out[i + 1] = Math.round(rgba[i + 1] * a);
    out[i + 2] = Math.round(rgba[i] * a);
    out[i + 3] = rgba[i + 3];
  }
  return out;
}
