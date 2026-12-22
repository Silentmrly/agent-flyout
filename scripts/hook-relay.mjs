#!/usr/bin/env node
// Claude Code hook → Agent Flyout. Silent and quick: a hook must never get in Claude's way.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readHub() {
  const beside = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hub.json');
  const candidates = [process.env.AGENT_FLYOUT_HUB_FILE, beside, path.join(os.homedir(), '.agent-flyout', 'hub.json')];
  for (const file of candidates.filter(Boolean)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // try the next place
    }
  }
  return null;
}

let payload = {};
try {
  payload = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
  // called without input
}

const name = String(process.argv[2] || payload.hook_event_name || '').toLowerCase();
const event = name.includes('stop') ? 'completed' : name.includes('notification') ? 'waiting_approval' : 'running';
const detail =
  event === 'completed' ? payload.last_assistant_message : event === 'waiting_approval' ? payload.message : payload.prompt;

const hub = readHub();
if (hub?.port && hub?.token) {
  try {
    await fetch(`http://127.0.0.1:${hub.port}/api/hooks/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hub.token}` },
      body: JSON.stringify({
        agent: 'claude',
        event,
        cwd: payload.cwd || process.cwd(),
        sessionId: payload.session_id,
        detail: detail ? String(detail).slice(0, 300) : undefined
      }),
      signal: AbortSignal.timeout(1500)
    });
  } catch {
    // Agent Flyout is not running
  }
}
