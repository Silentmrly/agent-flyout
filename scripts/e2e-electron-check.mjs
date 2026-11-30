import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(__dirname_fallback());

function __dirname_fallback() {
  return path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
}

const electronExe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
if (!fs.existsSync(electronExe)) {
  console.error('Electron executable missing:', electronExe);
  process.exit(1);
}

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-electron-e2e-'));
const screenshotDir =
  process.env.AGENT_FLYOUT_SCREENSHOT_DIR || path.join(os.tmpdir(), 'af-ui-check');
fs.mkdirSync(screenshotDir, { recursive: true });

const child = spawn(electronExe, ['--disable-gpu', root], {
  env: {
    ...process.env,
    AGENT_FLYOUT_SELFTEST: '1',
    AGENT_FLYOUT_DATA_DIR: tmpDataDir,
    AGENT_FLYOUT_SCREENSHOT_DIR: screenshotDir
  },
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe']
});

let stdout = '';
let stderr = '';
child.stdout.on('data', d => {
  stdout += d.toString('utf8');
});
child.stderr.on('data', d => {
  stderr += d.toString('utf8');
});

const timeout = setTimeout(() => {
  child.kill();
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  console.error('Electron E2E timed out. stdout:', stdout, 'stderr:', stderr);
  process.exit(1);
}, 25000);

child.on('close', code => {
  clearTimeout(timeout);
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  const okLine = stdout.split(/\r?\n/).find(l => l.startsWith('SELFTEST_OK'));
  if (code !== 0 || !okLine) {
    console.error('Electron E2E failed. code:', code, 'stdout:', stdout, 'stderr:', stderr);
    process.exit(1);
  }
  const payload = JSON.parse(okLine.replace(/^SELFTEST_OK\s+/, ''));
  if (payload.capsuleBadges < 3 || payload.tabCount !== 6 || payload.bodyTextLen < 20) {
    console.error('Electron E2E assertions failed:', payload);
    process.exit(1);
  }
  if (process.platform === 'win32') {
    const edge = payload.edgeCheck;
    if (
      !edge ||
      !edge.isPopup ||
      edge.rgnKind !== 0 ||
      edge.cornerAlpha !== 0 ||
      edge.centerAlpha !== 255 ||
      edge.semiAlphaPixels <= 40
    ) {
      console.error('Edge/alpha smoothness assertion failed:', edge);
      process.exit(1);
    }
  }
  for (const file of [
    'capsule.png',
    'capsule-populated.png',
    'capsule-on-wallpaper.png',
    'flyout-light.png',
    'settings-light.png',
    'flyout-dark.png'
  ]) {
    const full = path.join(screenshotDir, file);
    if (!fs.existsSync(full) || fs.statSync(full).size < 1000) {
      console.error('Missing or empty screenshot:', full);
      process.exit(1);
    }
  }
  console.log('ELECTRON_E2E_PASSED:', JSON.stringify(payload));
});
