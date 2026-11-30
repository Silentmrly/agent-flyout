import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatCommandArgs, parseCommandArgs } from '../src/shared/args';
import { setTomlNotifyLine, upsertTomlMcpServer } from '../src/main/integrations/tomlEditor';
import { ConfigMountManager, resolveConfigPaths } from '../src/main/integrations/configManager';
import { McpSyncManager } from '../src/main/integrations/mcpSync';
import { AppDatabase } from '../src/main/storage/db';

describe('Args Quoting, TOML Edge Cases, & Config Path Resolution', () => {
  it('parses and formats quoted Windows paths containing spaces', () => {
    const input = '"C:\\Program Files\\My Tool\\server.js" --mode \'read only\' --port 8080';
    const parsed = parseCommandArgs(input);
    expect(parsed).toEqual(['C:\\Program Files\\My Tool\\server.js', '--mode', 'read only', '--port', '8080']);
    const formatted = formatCommandArgs(parsed);
    expect(parseCommandArgs(formatted)).toEqual(parsed);
  });

  it('replaces multi-line notify array in config.toml without touching sections below', () => {
    const toml = [
      'model = "gpt-5"',
      'notify = [',
      '  "C:\\\\Tools\\\\old.exe",',
      '  "arg1"',
      ']',
      '',
      '[features]',
      'fast = true',
      ''
    ].join('\n');

    const updated = setTomlNotifyLine(toml, ['node', 'C:\\app\\scripts\\codex-notify-chain.mjs']);
    expect(updated).not.toContain('old.exe');
    expect(updated).not.toContain('arg1');
    expect(updated).toContain('codex-notify-chain.mjs');
    expect(updated).toContain('[features]\nfast = true');
  });

  it('handles quoted MCP server names with dots and removes everywhere cleanly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-remove-'));
    const db = new AppDatabase(path.join(tmp, '.agent-flyout'));
    const sync = new McpSyncManager(db, { homeDir: tmp });

    const toml = upsertTomlMcpServer('', 'my.dotted.srv', {
      command: 'node',
      args: ['a.js'],
      env: { KEY: '1' }
    });
    expect(toml).toContain('[mcp_servers."my.dotted.srv"]');

    sync.upsertAndSync(
      { name: 'my.dotted.srv', command: 'node', args: ['a.js'], env: { KEY: '1' } },
      { claude: true, codex: true, antigravity: true }
    );
    expect(sync.listUnified().some(e => e.name === 'my.dotted.srv')).toBe(true);

    // Verify ~/.claude.json (not ~/.claude/.claude.json) was updated
    const paths = resolveConfigPaths({ homeDir: tmp, dataDir: db.getDataDir() });
    expect(paths.claudeJson).toBe(path.join(tmp, '.claude.json'));
    expect(fs.existsSync(paths.claudeJson)).toBe(true);

    const afterRemove = sync.removeServerEverywhere('my.dotted.srv');
    expect(afterRemove.some(e => e.name === 'my.dotted.srv')).toBe(false);

    // Verify ConfigMountManager resolves real appRoot with package.json
    const mgr = new ConfigMountManager({ homeDir: tmp, dataDir: db.getDataDir() });
    expect(fs.existsSync(path.join(resolveConfigPaths().appRoot, 'package.json'))).toBe(true);
    expect(mgr.getStatus().codexMounted).toBe(false);

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
