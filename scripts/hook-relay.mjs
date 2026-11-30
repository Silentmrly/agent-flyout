#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HUB_FILE = process.env.AGENT_FLYOUT_HUB_FILE || path.join(os.homedir(), '.agent-flyout', 'hub.json');

async function main() {
  let stdinText = '';
  try {
    stdinText = fs.readFileSync(0, 'utf8');
  } catch {
    // ignore
  }

  let payload = {};
  try {
    payload = stdinText.trim() ? JSON.parse(stdinText) : {};
  } catch {
    payload = { raw: stdinText };
  }

  const eventArg = process.argv[2] || payload.hook_event_name || 'unknown';
  let mappedEvent = 'running';
  if (String(eventArg).toLowerCase().includes('stop')) {
    mappedEvent = 'completed';
  } else if (
    String(eventArg).toLowerCase().includes('notification') ||
    String(payload.notification_type || '').toLowerCase().includes('permission')
  ) {
    mappedEvent = 'waiting_approval';
  } else if (String(eventArg).toLowerCase().includes('prompt')) {
    mappedEvent = 'running';
  }

  let hub;
  try {
    hub = JSON.parse(fs.readFileSync(HUB_FILE, 'utf8'));
  } catch {
    process.exit(0);
  }

  if (!hub?.port || !hub?.token) process.exit(0);

  try {
    await fetch(`http://127.0.0.1:${hub.port}/api/hooks/event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hub.token}`
      },
      body: JSON.stringify({
        agent: 'claude',
        event: mappedEvent,
        cwd: payload.cwd || process.cwd(),
        sessionId: payload.session_id || undefined,
        detail: payload.message || payload.notification_type || String(eventArg)
      }),
      signal: AbortSignal.timeout(1500)
    });
  } catch {
    // never block caller hook
  }
}

void main();
