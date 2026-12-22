import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatCommandArgs, parseCommandArgs } from '../src/shared/args';
import { formatCny, formatDuration, formatDurationShort, formatTokens } from '../src/shared/format';
import { costUsd } from '../src/shared/pricing';
import { drawGauge } from '../src/main/app/gaugeIcon';
import { isReachable, placeDeck, placeStrip, snapSide } from '../src/main/app/geometry';
import { AttentionCenter } from '../src/main/attention';
import { parseRegistryProxy } from '../src/main/net/proxy';
import { redactSecrets } from '../src/main/security/redactor';
import { Database } from '../src/main/storage/database';
import { SettingsStore, normalizeSettings } from '../src/main/storage/settings';
import { onCleanup, tempDir } from './helpers';

const HD = { x: 0, y: 0, width: 1920, height: 1040 };

describe('strip and deck placement', () => {
  const size = { width: 300.4, height: 48, barHeight: 48 };

  it('sticks to its edge whatever its size', () => {
    expect(placeStrip({ x: 900, y: 200 }, { width: 40, height: 160, barHeight: 160 }, HD, 'right')).toEqual({ x: 1880, y: 200, width: 40, height: 160 });
    expect(placeStrip({ x: 900, y: 200 }, size, HD, 'right').x).toBe(1920 - 301);
    expect(placeStrip({ x: 900, y: 200 }, size, HD, 'top').y).toBe(0);
  });

  it('opens the popup away from the screen edge without moving the bar', () => {
    const tall = { width: 300, height: 148, barHeight: 48 };
    expect(placeStrip({ x: 100, y: 100 }, tall, HD, 'none').y).toBe(100);
    expect(placeStrip({ x: 100, y: 980 }, tall, HD, 'none').y).toBe(880);
  });

  it('never leaves the screen and snaps only near an edge', () => {
    expect(placeStrip({ x: 5000, y: -50 }, size, HD, 'none')).toMatchObject({ x: 1619, y: 0 });
    expect(snapSide({ x: 6, y: 300, width: 300, height: 48 }, HD)).toBe('left');
    expect(snapSide({ x: 1612, y: 300, width: 300, height: 48 }, HD)).toBe('right');
    expect(snapSide({ x: 500, y: 3, width: 300, height: 48 }, HD)).toBe('top');
    expect(snapSide({ x: 500, y: 300, width: 300, height: 48 }, HD)).toBe('none');
  });

  it('opens the deck beside the strip and forgets positions on a missing monitor', () => {
    const deck = placeDeck({ x: 1500, y: 80, width: 300, height: 48 }, { width: 980, height: 680 }, HD);
    expect(deck).toEqual({ x: 928, y: 138, width: 980, height: 680 });
    expect(isReachable(deck, [HD])).toBe(true);
    expect(isReachable({ ...deck, x: 2500 }, [HD])).toBe(false);
  });
});

describe('attention', () => {
  it('shows a blocked agent before news and drops news after a moment', () => {
    let clock = 1000;
    const a = new AttentionCenter(null, () => clock);
    const item = (key: string, severity: 'act' | 'info') => ({ key, severity, kind: 'mention' as const, agent: 'claude' as const, title: key, message: '', workspacePath: null });
    a.push(item('news', 'info'));
    expect(a.popup()?.key).toBe('news');
    a.push(item('blocked', 'act'));
    expect(a.popup()?.key).toBe('blocked');
    a.resolve('blocked');
    clock += 11_000;
    expect(a.popup()).toBeNull();
    expect(a.list()).toHaveLength(1);
  });

  it('updates in place and asks again after an ordinary dismissal', () => {
    const a = new AttentionCenter();
    const item = { key: 'k', severity: 'act' as const, kind: 'approval' as const, agent: 'claude' as const, title: 't', message: '1', workspacePath: null };
    expect(a.push(item)).not.toBeNull();
    expect(a.push({ ...item, message: '2' })).toBeNull();
    expect(a.list().map(i => i.message)).toEqual(['2']);
    a.dismissAll();
    expect(a.push(item)).not.toBeNull();
  });
});

describe('settings', () => {
  it('migrates v0.1 settings and moves the token out of clear text', () => {
    const dir = tempDir();
    const db = new Database(dir);
    onCleanup(() => db.close());
    db.setKv('settings', { scale: 9, theme: 'neon', showDshBadge: true, claudeOAuthToken: ' secret ', capsulePosition: { x: 1, y: 2 } });
    const box = { encrypt: (s: string) => Buffer.from(s).toString('base64'), decrypt: (s: string) => Buffer.from(s, 'base64').toString() };
    const s = new SettingsStore(db, box);
    expect(s.get()).toMatchObject({ scale: 1.8, theme: 'system', capsulePosition: { x: 1, y: 2 }, enabledAgents: { dsh: true } });
    expect(s.getClaudeToken()).toBe('secret');
    expect(JSON.stringify([db.getKv('settings'), db.getKv('claudeToken'), s.view()])).not.toContain('secret');
    expect(new SettingsStore(db, box).getClaudeToken()).toBe('secret');
  });

  it('never hides the last agent', () => {
    const none = { claude: false, codex: false, antigravity: false, dsh: false };
    expect(Object.values(normalizeSettings({ enabledAgents: none }).enabledAgents)).toContain(true);
  });

  it('starts fresh from a damaged database and keeps the old file', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'flyout.sqlite'), 'garbage '.repeat(500));
    const db = new Database(dir);
    onCleanup(() => db.close());
    expect(db.getKv('settings')).toBeNull();
    expect(fs.readdirSync(dir).some(f => f.includes('damaged'))).toBe(true);
  });
});

describe('small things', () => {
  it('round-trips quoted arguments', () => {
    const args = ['--root', 'C:\\Program Files\\x', 'say "hi"', "it's"];
    expect(parseCommandArgs(formatCommandArgs(args))).toEqual(args);
  });

  it('writes numbers the way they are read', () => {
    expect([formatDuration(160 * 60_000), formatDurationShort(160 * 60_000), formatDuration(0)]).toEqual(['2小时40分', '2h40', '不到1分']);
    expect([formatTokens(950), formatTokens(12_345), formatTokens(230_000_000)]).toEqual(['950', '1.2万', '2.30亿']);
    expect([formatCny(6.123, true), formatCny(12_345, true)]).toEqual(['¥6.12', '¥1.2万']);
  });

  it('charges cached tokens less than fresh ones', () => {
    const cost = (over: object) => costUsd({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, ...over }, 'claude-sonnet-4-5', 'claude');
    expect(cost({ cacheRead: 1e6 })).toBeLessThan(cost({ input: 1e6 }));
    expect(cost({ output: 1e6 })).toBeGreaterThan(cost({ input: 1e6 }));
  });

  it('reads both proxy formats from the registry', () => {
    const reg = (v: string, on = 1) => `    ProxyEnable    REG_DWORD    0x${on}\r\n    ProxyServer    REG_SZ    ${v}\r\n`;
    expect(parseRegistryProxy(reg('127.0.0.1:7897'))).toEqual({ host: '127.0.0.1', port: 7897 });
    expect(parseRegistryProxy(reg('http=a:1;https=b:2'))).toEqual({ host: 'b', port: 2 });
    expect(parseRegistryProxy(reg('127.0.0.1:7897', 0))).toBeNull();
  });

  it('removes secrets and leaves ordinary code alone', () => {
    const fake = (p: string, n: number) => p + 'aB3'.repeat(n);
    const text = [
      `ANTHROPIC_API_KEY="${fake('x', 9)}"`,
      fake('ghp_', 12),
      `AKIA${'Q'.repeat(16)}`,
      `postgres://app:${fake('p', 4)}@db/x`,
      `Authorization: Bearer ${fake('t', 10)}`,
      `eyJ${'a'.repeat(12)}.eyJ${'b'.repeat(12)}.${'c'.repeat(12)}`
    ].join('\n');
    const r = redactSecrets(text);
    expect(r.sanitizedText).not.toMatch(/aB3aB3|QQQQ|bbbb/);
    expect(r.sanitizedText).toContain('postgres://app:');
    const code = 'const token = getToken(); // sk-learn, https://x.dev/a:b@c\nfor (const key of keys) {}';
    expect(redactSecrets(code)).toEqual({ sanitizedText: code, redactedCount: 0 });
  });

  it('draws the tray gauge at the given levels', () => {
    const px = drawGauge(16, [{ level: 1, color: '#ff0000' }, { level: 0, color: '#ff0000' }], null, '#808080');
    const at = (x: number, y: number) => [...px.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
    expect(at(4, 8)).toEqual([255, 0, 0, 255]);
    expect(at(12, 8)).toEqual([128, 128, 128, 150]);
    expect(at(0, 0)[3]).toBe(0);
  });
});
