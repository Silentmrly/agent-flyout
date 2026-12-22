import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { putServer, readCodexConfig, removeServer, setNotify } from '../src/main/integrations/codexToml';
import { ConfigWriter } from '../src/main/integrations/configFiles';
import { gitDiff, gitGlance } from '../src/main/integrations/git';
import { McpServers } from '../src/main/integrations/mcpServers';
import { Mounts } from '../src/main/integrations/mounts';
import { Database } from '../src/main/storage/database';
import { onCleanup, tempDir, write } from './helpers';

const scriptsDir = path.resolve(__dirname, '..', 'scripts');

function setup() {
  const home = tempDir();
  const dataDir = path.join(home, '.agent-flyout');
  const db = new Database(dataDir);
  onCleanup(() => db.close());
  const writer = new ConfigWriter(path.join(dataDir, 'backups'));
  const file = {
    claude: path.join(home, '.claude.json'),
    settings: path.join(home, '.claude', 'settings.json'),
    codex: path.join(home, '.codex', 'config.toml'),
    agy: path.join(home, '.gemini', 'config', 'mcp_config.json')
  };
  const json = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const text = (f: string) => fs.readFileSync(f, 'utf8');
  return { home, dataDir, db, file, json, text, mcp: new McpServers(db, writer, home), mounts: () => new Mounts(writer, { homeDir: home, dataDir, scriptsDir }) };
}

const TOML = `# my config
model = "gpt-5-codex"
notify = [
  "python",  # keep [this] comment
  "C:\\\\tools\\\\notify.py"
]

[mcp_servers.files]
command = "npx"
args = ["-y", "server"]
startup_timeout_sec = 20
[mcp_servers.files.env]
TOKEN = "a[b]"

# about the project
[projects."/work/[odd] name"]
trust_level = "trusted"
instructions = """
[mcp_servers.files]
not a real header
"""
`;

describe('Codex TOML', () => {
  it('reads notify and servers', () => {
    const c = readCodexConfig(TOML);
    expect(c.notify).toEqual(['python', 'C:\\tools\\notify.py']);
    expect(c.mcpServers.files).toMatchObject({ startup_timeout_sec: 20, env: { TOKEN: 'a[b]' } });
  });

  it('removes one server with its sub-tables and nothing else', () => {
    const out = removeServer(TOML, 'files');
    expect(parse(out).mcp_servers).toBeUndefined();
    expect(out).toContain('# about the project');
    expect(out).toContain('not a real header');
    expect(out).toContain('# keep [this] comment');
  });

  it('puts a server back exactly', () => {
    const before = readCodexConfig(TOML).mcpServers.files;
    const out = putServer(removeServer(TOML, 'files'), 'files', before);
    expect(parse(out)).toEqual(parse(TOML));
  });

  it('replaces, clears and inserts notify, keeping Windows line endings', () => {
    const crlf = TOML.replace(/\n/g, '\r\n');
    const out = setNotify(crlf, ['node', 'C:\\x.mjs']);
    expect(readCodexConfig(out).notify).toEqual(['node', 'C:\\x.mjs']);
    expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    expect(readCodexConfig(setNotify(out, null)).notify).toBeNull();
    expect(readCodexConfig(setNotify('[a]\nb = 1\n', ['x']))).toEqual({ notify: ['x'], mcpServers: {} });
    expect(readCodexConfig(setNotify('', ['x'])).notify).toEqual(['x']);
  });

  it('refuses instead of guessing when the layout is unusual or broken', () => {
    expect(() => removeServer('mcp_servers = { files = { command = "x" } }\n', 'files')).toThrow('手动编辑');
    expect(() => putServer('a = = 1', 'files', { command: 'x' })).toThrow('解析失败');
  });
});

describe('MCP servers', () => {
  it('parks and restores an entry with every key it had', () => {
    const t = setup();
    const entry = { type: 'http', url: 'https://x.dev/mcp', headers: { A: '1' }, timeout: 5, custom: { deep: true } };
    write(t.file.claude, JSON.stringify({ mcpServers: { remote: entry }, other: 1 }));
    expect(t.mcp.toggle('claude', 'remote', false).entries[0].slots.claude.state).toBe('parked');
    expect(t.json(t.file.claude)).toEqual({ mcpServers: {}, other: 1 });
    t.mcp.toggle('claude', 'remote', true);
    expect(t.json(t.file.claude).mcpServers.remote).toEqual(entry);
  });

  it('writes a remote server in each agent’s own dialect', () => {
    const t = setup();
    t.mcp.save({ name: 'remote', command: '', args: [], env: {}, url: 'https://x.dev/mcp', headers: { K: 'v' } }, ['claude', 'codex', 'antigravity']);
    expect(t.json(t.file.claude).mcpServers.remote).toEqual({ type: 'http', url: 'https://x.dev/mcp', headers: { K: 'v' } });
    expect(t.json(t.file.agy).mcpServers.remote).toEqual({ serverUrl: 'https://x.dev/mcp', headers: { K: 'v' } });
    expect(readCodexConfig(t.text(t.file.codex)).mcpServers.remote).toEqual({ url: 'https://x.dev/mcp', http_headers: { K: 'v' } });
    const [entry] = t.mcp.report().entries;
    expect(entry.config).toMatchObject({ url: 'https://x.dev/mcp', headers: { K: 'v' } });
    t.mcp.remove('remote');
    expect(t.mcp.report().entries).toEqual([]);
  });

  it('copies a server to an agent that never had it, and keeps extra keys when editing', () => {
    const t = setup();
    write(t.file.codex, TOML);
    t.mcp.toggle('claude', 'files', true);
    expect(t.json(t.file.claude).mcpServers.files).toEqual({ command: 'npx', args: ['-y', 'server'], env: { TOKEN: 'a[b]' } });
    t.mcp.save({ name: 'files', command: 'node', args: ['s.js'], env: {} }, ['codex']);
    expect(readCodexConfig(t.text(t.file.codex)).mcpServers.files).toEqual({ command: 'node', args: ['s.js'], startup_timeout_sec: 20 });
  });

  it('never touches a file it cannot parse', () => {
    const t = setup();
    const broken = '{ "mcpServers": { // comment\n } }';
    write(t.file.claude, broken);
    const r = t.mcp.report();
    expect(r.problems.claude).toContain('不是有效的 JSON');
    expect(() => t.mcp.save({ name: 'a', command: 'x', args: [], env: {} }, ['codex', 'claude'])).toThrow('不是有效的 JSON');
    expect(t.text(t.file.claude)).toBe(broken);
    expect(fs.existsSync(t.file.codex)).toBe(false);
  });

  it('carries over what v0.1 had stashed', () => {
    const t = setup();
    t.db.setKv('mcpStash', { codex: { old: { name: 'old', command: 'x', args: ['1'], env: {} } } });
    expect(t.mcp.report().entries).toMatchObject([{ name: 'old', slots: { codex: { state: 'parked' }, claude: { state: 'absent' } } }]);
    t.mcp.toggle('codex', 'old', true);
    expect(readCodexConfig(t.text(t.file.codex)).mcpServers.old).toEqual({ command: 'x', args: ['1'] });
  });
});

describe('mounting', () => {
  it('connects all three and leaves no trace when removed', () => {
    const t = setup();
    const settings = { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-own-hook' }] }] } };
    write(t.file.settings, JSON.stringify(settings, null, 2));
    write(t.file.claude, JSON.stringify({ projects: {} }, null, 2));
    write(t.file.codex, TOML);
    const m = t.mounts();
    expect(m.status().targets.map(x => x.state)).toEqual(['absent', 'absent', 'absent']);

    const status = m.mount();
    expect(status.targets.map(x => x.state)).toEqual(['mounted', 'mounted', 'mounted']);
    expect(status.chainedNotify).toEqual(['python', 'C:\\tools\\notify.py']);
    expect(t.json(t.file.settings).hooks.Stop).toHaveLength(2);
    expect(fs.existsSync(path.join(t.dataDir, 'bin', 'codex-notify-chain.mjs'))).toBe(true);
    m.mount(); // twice changes nothing
    expect(t.json(t.file.settings).hooks.Stop).toHaveLength(2);

    m.unmount();
    expect(t.json(t.file.settings)).toEqual(settings);
    expect(t.json(t.file.claude)).toEqual({ projects: {}, mcpServers: {} });
    expect(parse(t.text(t.file.codex))).toEqual(parse(TOML));
    expect(m.status().lastBackupAtMs).not.toBeNull();
  });

  it('spots a mount from an older version and repairs it', () => {
    const t = setup();
    write(t.file.agy, JSON.stringify({ mcpServers: { 'agent-flyout': { command: 'node', args: ['C:\\Temp\\gone\\scripts\\mcp-server.mjs'] } } }));
    const m = t.mounts();
    expect(m.status().targets[2].state).toBe('outdated');
    expect(m.mount(['antigravity']).targets.map(x => x.state)).toEqual(['absent', 'absent', 'mounted']);
  });

  it('keeps a notify program the user set up afterwards', () => {
    const t = setup();
    const m = t.mounts();
    m.mount(['codex']);
    fs.writeFileSync(t.file.codex, setNotify(t.text(t.file.codex), ['mine']));
    m.unmount(['codex']);
    expect(readCodexConfig(t.text(t.file.codex)).notify).toEqual(['mine']);
  });

  it('connects the healthy agents even if one config is broken', () => {
    const t = setup();
    write(t.file.settings, '{ nope');
    const m = t.mounts();
    expect(() => m.mount()).toThrow('settings.json');
    expect(m.status().targets.map(x => x.state)).toEqual(['blocked', 'mounted', 'mounted']);
    expect(fs.existsSync(t.file.claude)).toBe(false);
  });
});

describe('git', () => {
  it('summarises a repository, including one without commits, and shows new files in the diff', async () => {
    const dir = tempDir();
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    write(path.join(dir, 'a.txt'), 'one\n');
    expect(await gitGlance(dir)).toMatchObject({ ok: true, branch: 'main', untracked: 1 });
    git('add', '.');
    git('commit', '-qm', 'x');
    write(path.join(dir, 'a.txt'), 'two\n');
    write(path.join(dir, '新 文件.txt'), 'fresh\n');
    expect(await gitGlance(dir)).toMatchObject({ modified: 1, untracked: 1, insertions: 1, deletions: 1, files: [{ path: 'a.txt' }, { path: '新 文件.txt' }] });
    const diff = await gitDiff(dir);
    expect(diff).toContain('+two');
    expect(diff).toContain('+fresh');
    expect(await gitGlance(tempDir())).toMatchObject({ ok: false, error: '不是 Git 仓库' });
  });
});
