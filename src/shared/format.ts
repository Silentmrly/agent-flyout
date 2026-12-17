/** Small display helpers shared by the capsule and the flyout. Pure, so they are unit-tested. */

/** "2天3h" / "4h12m" / "8m" until a quota window resets; '' when unknown. */
export function formatCountdown(resetsAtMs: number | null | undefined, nowMs: number = Date.now()): string {
  if (!resetsAtMs) return '';
  const diff = resetsAtMs - nowMs;
  if (diff <= 0) return '即将重置';
  const totalMin = Math.floor(diff / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天${hours}h`;
  if (hours > 0) return `${hours}h${mins}m`;
  return `${mins}m`;
}

/** How long ago a snapshot was taken, e.g. "刚刚" / "12 分钟前"; '' when never updated. */
export function formatRelativeAge(atMs: number | null | undefined, nowMs: number = Date.now()): string {
  if (!atMs) return '';
  const diff = Math.max(0, nowMs - atMs);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** Data older than this is shown as stale in the UI. */
export const STALE_SNAPSHOT_MS = 30 * 60_000;

export function isSnapshotStale(atMs: number | null | undefined, nowMs: number = Date.now()): boolean {
  return !!atMs && nowMs - atMs > STALE_SNAPSHOT_MS;
}

function splitPath(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean);
}

/**
 * Short labels for workspace paths. Uses the folder name, and adds the parent folder
 * when two workspaces share a name (e.g. two "web" checkouts), so the dropdown never
 * shows two identical entries.
 */
export function workspaceLabels(paths: string[]): Map<string, string> {
  const byBase = new Map<string, string[]>();
  for (const p of paths) {
    const parts = splitPath(p);
    const base = (parts[parts.length - 1] || p).toLowerCase();
    byBase.set(base, [...(byBase.get(base) || []), p]);
  }
  const labels = new Map<string, string>();
  for (const p of paths) {
    const parts = splitPath(p);
    const base = parts[parts.length - 1] || p;
    const clash = (byBase.get(base.toLowerCase()) || []).length > 1;
    labels.set(p, clash && parts.length > 1 ? `${base}（${parts[parts.length - 2]}）` : base);
  }
  return labels;
}

/**
 * Human-readable text for an error caught in the renderer. Errors thrown in the
 * main process arrive as "Error invoking remote method 'x:y': Error: real text";
 * only the real text means anything to the user.
 */
export function errorText(err: unknown): string {
  let text = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  text = text.replace(/^Error invoking remote method '[^']*':\s*/, '');
  text = text.replace(/^(?:[A-Za-z]*Error):\s*/, '');
  return text.trim() || '未知错误';
}
