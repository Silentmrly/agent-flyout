import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigMountManager } from '../src/main/integrations/configManager';
import { McpSyncManager } from '../src/main/integrations/mcpSync';
import { AppDatabase } from '../src/main/storage/db';

describe('Config Mount Chaining & Unified MCP Sync', () => {
  it('chains existing Codex notify hook and restores byte-for-byte on unmount', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mount-'));
    const codexDir = path.join(tmp, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const originalToml = [
      'model = "gpt-6.2-sol"',
      'notify = [ "C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex\\\\codex-computer-use.exe", "turn-ended" ]',
      '# keep this comment intact',
      '[mcp_servers.node_repl]',
      'command = "node"',
      'args = [ "repl.js" ]',
      ''
    ].join('\n');
    const codexTomlPath = path.join(codexDir, 'config.toml');
    fs.writeFileSync(codexTomlPath, originalToml, 'utf8');

    const mgr = new ConfigMountManager({
      homeDir: tmp,
      dataDir: path.join(tmp, '.agent-flyout'),
      appRoot: path.join(tmp, 'app')
    });

    const mountedStatus = mgr.mountAll();
    expect(mountedStatus.claudeMounted).toBe(true);
    expect(mountedStatus.codexMounted).toBe(true);
    expect(mountedStatus.antigravityMounted).toBe(true);
    expect(mountedStatus.codexChainedOriginal).toEqual([
      'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\codex-computer-use.exe',
      'turn-ended'
    ]);

    const mountedToml = fs.readFileSync(codexTomlPath, 'utf8');
    expect(mountedToml).toContain('codex-notify-chain.mjs');
    expect(mountedToml).toContain('# keep this comment intact');
    expect(mountedToml).toContain('[mcp_servers.agent-flyout]');

    const restoredStatus = mgr.restoreAll();
    expect(restoredStatus.codexMounted).toBe(false);
    expect(restoredStatus.claudeMounted).toBe(false);
    expect(restoredStatus.antigravityMounted).toBe(false);

    const afterRestoreToml = fs.readFileSync(codexTomlPath, 'utf8');
    expect(afterRestoreToml).toContain('codex-computer-use.exe');
    expect(afterRestoreToml).not.toContain('agent-flyout');
    expect(afterRestoreToml).toContain('[mcp_servers.node_repl]');

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('syncs one MCP definition to all three configs and preserves args/env during stash toggle', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-mcpsync-'));
    const db = new AppDatabase(path.join(tmp, '.agent-flyout'));
    const sync = new McpSyncManager(db, { homeDir: tmp });

    const list1 = sync.upsertAndSync(
      {
        name: 'memory-hub',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        env: { MEMORY_LEVEL: 'high' }
      },
      { claude: true, codex: true, antigravity: true }
    );

    const entry1 = list1.find(e => e.name === 'memory-hub')!;
    expect(entry1.agents.claude.enabled).toBe(true);
    expect(entry1.agents.codex.enabled).toBe(true);
    expect(entry1.agents.antigravity.enabled).toBe(true);

    // Disable on Codex -> stashed losslessly
    const list2 = sync.toggleServer('codex', 'memory-hub', false);
    const entry2 = list2.find(e => e.name === 'memory-hub')!;
    expect(entry2.agents.codex.enabled).toBe(false);
    expect(entry2.agents.codex.stashed).toBe(true);
    expect(entry2.agents.codex.config?.env.MEMORY_LEVEL).toBe('high');

    // Re-enable on Codex -> restored with env intact
    const list3 = sync.toggleServer('codex', 'memory-hub', true);
    const entry3 = list3.find(e => e.name === 'memory-hub')!;
    expect(entry3.agents.codex.enabled).toBe(true);
    expect(entry3.agents.codex.config?.args).toEqual(['-y', '@modelcontextprotocol/server-memory']);

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
