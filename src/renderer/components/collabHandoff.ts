import type { CollabChannel } from '../../shared/types';

/**
 * Lets other tabs (e.g. the prompt library) hand text to the collab composer
 * instead of posting it straight to the board. The collab tab picks it up on
 * open, switches to the right channel and appends it to that channel's draft,
 * so the user can still edit it and choose who to @ before anything is sent.
 */
const KEY = 'agent-flyout:collab:queued';

export interface QueuedCollabDraft {
  workspacePath: string | null;
  text: string;
}

export function queueCollabDraft(workspacePath: string | null, text: string): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ workspacePath, text } satisfies QueuedCollabDraft));
  } catch {
    // storage unavailable: the collab tab simply opens without it
  }
}

export function peekQueuedCollabDraft(): QueuedCollabDraft | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as QueuedCollabDraft;
    return parsed && typeof parsed.text === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearQueuedCollabDraft(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}

const norm = (p: string) => p.trim().replace(/[\\/]+$/, '').toLowerCase();

/** Channel id for a workspace folder; mirrors the hub, which keys channels by the lower-cased path. */
export function channelIdForWorkspace(channels: CollabChannel[], workspacePath: string | null): string {
  if (!workspacePath) return '#global';
  const key = norm(workspacePath);
  const hit = channels.find(c => (c.workspacePath && norm(c.workspacePath) === key) || norm(c.id) === key);
  return hit ? hit.id : key;
}
