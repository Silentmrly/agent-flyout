#!/usr/bin/env node
// `pnpm test:e2e [folder for screenshots]`. On Linux without a display run it under xvfb-run.
import fs from 'node:fs';
import path from 'node:path';
import { startDemo } from './demo.mjs';

const shots = process.argv[2] ? path.resolve(process.argv[2]) : '';
if (shots) fs.mkdirSync(shots, { recursive: true });
const args = ['--force-device-scale-factor=' + (process.env.E2E_SCALE || 1)];
if (process.platform === 'linux') args.push('--no-sandbox', '--disable-gpu');

let result = null;
const child = startDemo('e2e-main.cjs', {
  env: { E2E_SHOTS: shots },
  args,
  stdio: ['ignore', 'inherit', process.env.E2E_VERBOSE ? 'inherit' : 'ignore'],
  // The folder is about to be removed, so look at it first.
  beforeCleanup(home) {
    if (fs.existsSync(path.join(home, 'result.json'))) result = JSON.parse(fs.readFileSync(path.join(home, 'result.json'), 'utf8'));
    if (result && fs.existsSync(path.join(home, '.agent-flyout', 'hub.json'))) result.problems.push('退出后 hub.json 没有清理');
  }
});
const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
child.on('exit', (code, signal) => {
  clearTimeout(timer);
  const ok = result !== null && result.problems.length === 0 && code === 0;
  for (const p of result?.problems ?? ['应用没有正常走完']) console.error(`  ! ${p}`);
  console.log(ok ? `全部通过（${result.passed}/${result.total}），应用正常退出` : `没有通过，退出码 ${code ?? signal}`);
  process.exitCode = ok ? 0 : 1;
});
