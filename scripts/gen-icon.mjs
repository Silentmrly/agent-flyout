#!/usr/bin/env node
// Writes build/icon.ico from the same drawing code the tray uses. Needs `pnpm run build:main` first.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { drawGauge } = require(path.join(root, 'dist/main/main/app/gaugeIcon.js'));
const { AGENTS, WORKER_IDS } = require(path.join(root, 'dist/main/shared/agents.js'));

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function png(size) {
  const tubes = WORKER_IDS.map((id, i) => ({ level: [0.45, 0.85, 0.65][i], color: AGENTS[id].color }));
  const rgba = drawGauge(size, tubes, '#141415', '#38383d');
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const images = [16, 24, 32, 48, 64, 128, 256].map(size => ({ size, data: png(size) }));
const header = Buffer.alloc(6 + images.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(images.length, 4);
let offset = header.length;
images.forEach(({ size, data }, i) => {
  const at = 6 + i * 16;
  header.set([size % 256, size % 256, 0, 0, 1, 0, 32, 0], at);
  header.writeUInt32LE(data.length, at + 8);
  header.writeUInt32LE(offset, at + 12);
  offset += data.length;
});
fs.writeFileSync(path.join(root, 'build', 'icon.ico'), Buffer.concat([header, ...images.map(i => i.data)]));
if (process.argv[2]) fs.writeFileSync(process.argv[2], images[6].data);
console.log('build/icon.ico');
