#!/usr/bin/env node
// Runs the app on invented data in a temporary folder: `pnpm demo`. Your own accounts and settings are not used.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const electron = createRequire(import.meta.url)('electron');

export function startDemo(entry, { env = {}, args = [], stdio = 'inherit', beforeCleanup = () => {} } = {}) {
  if (!fs.existsSync(path.join(here, '..', 'dist', 'renderer', 'deck.html'))) {
    console.error('先运行 pnpm run build');
    process.exit(1);
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flyout-demo-'));
  fs.writeFileSync(path.join(home, '.demo'), '');
  const child = spawn(electron, [...args, path.join(here, entry)], {
    stdio,
    env: { ...process.env, AGENT_FLYOUT_HOME: home, AGENT_FLYOUT_DATA_DIR: path.join(home, '.agent-flyout'), ...env }
  });
  child.on('exit', () => {
    beforeCleanup(home);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return child;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startDemo('demo-main.cjs').on('exit', code => (process.exitCode = code ?? 1));
}
