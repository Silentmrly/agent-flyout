#!/usr/bin/env node
// Codex allows one `notify` program. This one calls the user's original first, then tells Agent Flyout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const beside = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const bases = [process.env.AGENT_FLYOUT_BASE_DIR, beside, path.join(os.homedir(), '.agent-flyout')].filter(Boolean);

function readJson(...files) {
  for (const file of files.filter(Boolean)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // try the next place
    }
  }
  return null;
}

const args = process.argv.slice(2);

const original = readJson(...bases.map(b => path.join(b, 'backups', 'codex-chained-notify.json')))?.notify;
if (Array.isArray(original) && original[0]) {
  try {
    const child = spawn(original[0], [...original.slice(1), ...args], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    // the original program is gone; nothing to forward to
  }
}

const hub = readJson(process.env.AGENT_FLYOUT_HUB_FILE, ...bases.map(b => path.join(b, 'hub.json')));
if (hub?.port && hub?.token) {
  let payload = {};
  try {
    payload = JSON.parse(args.find(a => a.trim().startsWith('{')) ?? '{}');
  } catch {
    // unknown format
  }
  const last = payload['last-assistant-message'];
  try {
    await fetch(`http://127.0.0.1:${hub.port}/api/hooks/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hub.token}` },
      body: JSON.stringify({
        agent: 'codex',
        event: 'completed',
        cwd: payload.cwd || process.cwd(),
        sessionId: payload['thread-id'] || payload.thread_id,
        detail: last ? String(last).slice(0, 300) : undefined
      }),
      signal: AbortSignal.timeout(1500)
    });
  } catch {
    // Agent Flyout is not running
  }
}
