#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BASE_DIR = process.env.AGENT_FLYOUT_BASE_DIR || path.join(os.homedir(), '.agent-flyout');
const HUB_FILE = process.env.AGENT_FLYOUT_HUB_FILE || path.join(BASE_DIR, 'hub.json');
const CHAINED_FILE = path.join(BASE_DIR, 'backups', 'codex-chained-notify.json');

function forwardOriginalNotify(extraArgs) {
  try {
    if (!fs.existsSync(CHAINED_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(CHAINED_FILE, 'utf8'));
    if (!Array.isArray(saved?.notify) || saved.notify.length === 0) return;
    const [exe, ...baseArgs] = saved.notify;
    if (!exe) return;
    const child = spawn(exe, [...baseArgs, ...extraArgs], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
  } catch {
    // never crash Codex notify pipeline
  }
}

async function reportToHub(extraArgs) {
  try {
    if (!fs.existsSync(HUB_FILE)) return;
    const hub = JSON.parse(fs.readFileSync(HUB_FILE, 'utf8'));
    if (!hub?.port || !hub?.token) return;

    let payload = {};
    for (const arg of extraArgs) {
      if (arg.trim().startsWith('{')) {
        try {
          payload = JSON.parse(arg);
          break;
        } catch {
          // ignore
        }
      }
    }

    await fetch(`http://127.0.0.1:${hub.port}/api/hooks/event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hub.token}`
      },
      body: JSON.stringify({
        agent: 'codex',
        event: 'completed',
        cwd: payload.cwd || process.cwd(),
        sessionId: payload['thread-id'] || payload.thread_id || undefined,
        detail: payload['last-assistant-message'] ? String(payload['last-assistant-message']).slice(0, 120) : 'turn-ended'
      }),
      signal: AbortSignal.timeout(1500)
    });
  } catch {
    // ignore
  }
}

const args = process.argv.slice(2);
forwardOriginalNotify(args);
void reportToHub(args);
