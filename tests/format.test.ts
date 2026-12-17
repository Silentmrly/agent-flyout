import { describe, expect, it } from 'vitest';
import {
  STALE_SNAPSHOT_MS,
  formatCountdown,
  formatRelativeAge,
  isSnapshotStale,
  workspaceLabels
} from '../src/shared/format';

const NOW = Date.UTC(2026, 11, 17, 8, 0, 0);

describe('format helpers', () => {
  it('formats reset countdowns relative to the given clock', () => {
    expect(formatCountdown(null, NOW)).toBe('');
    expect(formatCountdown(NOW - 1, NOW)).toBe('即将重置');
    expect(formatCountdown(NOW + 8 * 60_000, NOW)).toBe('8m');
    expect(formatCountdown(NOW + (4 * 60 + 12) * 60_000, NOW)).toBe('4h12m');
    expect(formatCountdown(NOW + (2 * 1440 + 3 * 60) * 60_000, NOW)).toBe('2天3h');
    // The same window reads differently 30 minutes later: countdowns must use a live clock.
    expect(formatCountdown(NOW + 40 * 60_000, NOW + 30 * 60_000)).toBe('10m');
  });

  it('describes snapshot age and flags stale data', () => {
    expect(formatRelativeAge(0, NOW)).toBe('');
    expect(formatRelativeAge(NOW - 20_000, NOW)).toBe('刚刚');
    expect(formatRelativeAge(NOW - 12 * 60_000, NOW)).toBe('12 分钟前');
    expect(formatRelativeAge(NOW - 3 * 3_600_000, NOW)).toBe('3 小时前');
    expect(formatRelativeAge(NOW - 50 * 3_600_000, NOW)).toBe('2 天前');
    expect(isSnapshotStale(NOW - STALE_SNAPSHOT_MS + 1000, NOW)).toBe(false);
    expect(isSnapshotStale(NOW - STALE_SNAPSHOT_MS - 1000, NOW)).toBe(true);
    expect(isSnapshotStale(0, NOW)).toBe(false);
  });

  it('disambiguates workspaces that share a folder name', () => {
    const labels = workspaceLabels(['C:\\work\\shop\\web', 'D:\\oss\\blog\\Web', 'C:\\work\\api', '/home/me/tools/']);
    expect(labels.get('C:\\work\\shop\\web')).toBe('web（shop）');
    expect(labels.get('D:\\oss\\blog\\Web')).toBe('Web（blog）');
    expect(labels.get('C:\\work\\api')).toBe('api');
    expect(labels.get('/home/me/tools/')).toBe('tools');
  });
});
