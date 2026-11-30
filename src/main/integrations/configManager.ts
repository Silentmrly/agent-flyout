import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { MountStatus } from '../../shared/types';
import { readCodexTomlData, removeTomlMcpServer, setTomlNotifyLine, upsertTomlMcpServer } from './tomlEditor';

export interface ConfigPaths {
  homeDir: string;
  dataDir: string;
  appRoot: string;
  claudeSettings: string;
  claudeJson: string;
  codexToml: string;
  agyMcpJson: string;
}

function findAppRoot(startDir = __dirname): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir, '..', '..', '..');
}

export function resolveConfigPaths(options: { homeDir?: string; dataDir?: string; appRoot?: string } = {}): ConfigPaths {
  const homeDir = options.homeDir || os.homedir();
  const dataDir = options.dataDir || path.join(homeDir, '.agent-flyout');
  const appRoot = options.appRoot || findAppRoot();
  return {
    homeDir,
    dataDir,
    appRoot,
    claudeSettings: path.join(homeDir, '.claude', 'settings.json'),
    claudeJson: path.join(homeDir, '.claude.json'),
    codexToml: path.join(homeDir, '.codex', 'config.toml'),
    agyMcpJson: path.join(homeDir, '.gemini', 'config', 'mcp_config.json')
  };
}

interface BackupManifest {
  createdAtMs: number;
  files: Record<string, { existed: boolean; sha256: string | null; backupPath: string }>;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function readJsonSafe(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

export class ConfigMountManager {
  private readonly paths: ConfigPaths;

  constructor(options: { homeDir?: string; dataDir?: string; appRoot?: string } = {}) {
    this.paths = resolveConfigPaths(options);
  }

  private getBackupDir(): string {
    return path.join(this.paths.dataDir, 'backups');
  }

  private getManifestPath(): string {
    return path.join(this.getBackupDir(), 'manifest.json');
  }

  private getChainedNotifyPath(): string {
    return path.join(this.getBackupDir(), 'codex-chained-notify.json');
  }

  private getScriptPath(name: string): string {
    return path.join(this.paths.appRoot, 'scripts', name);
  }

  getStatus(): MountStatus {
    const claudeSettings = readJsonSafe(this.paths.claudeSettings);
    const claudeJson = readJsonSafe(this.paths.claudeJson);
    const agyJson = readJsonSafe(this.paths.agyMcpJson);

    const claudeHasMcp = Boolean((claudeJson.mcpServers as Record<string, unknown> | undefined)?.['agent-flyout']);
    const hooks = (claudeSettings.hooks || {}) as Record<string, unknown>;
    const claudeHasHook = JSON.stringify(hooks).includes('hook-relay.mjs');

    let codexMounted = false;
    if (fs.existsSync(this.paths.codexToml)) {
      try {
        const parsed = readCodexTomlData(fs.readFileSync(this.paths.codexToml, 'utf8'));
        const hasMcp = Boolean(parsed.mcpServers['agent-flyout']);
        const hasChainNotify = Array.isArray(parsed.notify) && parsed.notify.join(' ').includes('codex-notify-chain.mjs');
        codexMounted = hasMcp && hasChainNotify;
      } catch {
        codexMounted = false;
      }
    }

    const antigravityMounted = Boolean((agyJson.mcpServers as Record<string, unknown> | undefined)?.['agent-flyout']);
    const manifest = readJsonSafe(this.getManifestPath()) as Partial<BackupManifest>;
    const chained = readJsonSafe(this.getChainedNotifyPath()) as { notify?: string[] };

    return {
      claudeMounted: claudeHasMcp && claudeHasHook,
      codexMounted,
      antigravityMounted,
      hasBackup: Boolean(manifest.createdAtMs),
      lastBackupAtMs: manifest.createdAtMs || null,
      codexChainedOriginal: Array.isArray(chained.notify) ? chained.notify : null
    };
  }

  private createBackupIfNeeded(): void {
    const backupDir = this.getBackupDir();
    fs.mkdirSync(backupDir, { recursive: true });
    if (fs.existsSync(this.getManifestPath())) return;

    const targets = [
      { key: 'claudeSettings', src: this.paths.claudeSettings, name: 'claude-settings.json.bak' },
      { key: 'claudeJson', src: this.paths.claudeJson, name: 'claude.json.bak' },
      { key: 'codexToml', src: this.paths.codexToml, name: 'codex-config.toml.bak' },
      { key: 'agyMcpJson', src: this.paths.agyMcpJson, name: 'agy-mcp_config.json.bak' }
    ];

    const manifest: BackupManifest = { createdAtMs: Date.now(), files: {} };
    for (const t of targets) {
      const backupPath = path.join(backupDir, t.name);
      if (fs.existsSync(t.src)) {
        const content = fs.readFileSync(t.src, 'utf8');
        fs.writeFileSync(backupPath, content, 'utf8');
        manifest.files[t.key] = { existed: true, sha256: sha256(content), backupPath };
      } else {
        manifest.files[t.key] = { existed: false, sha256: null, backupPath };
      }
    }
    writeFileAtomic(this.getManifestPath(), JSON.stringify(manifest, null, 2));
  }

  mountAll(): MountStatus {
    this.createBackupIfNeeded();

    const mcpScript = this.getScriptPath('mcp-server.mjs');
    const hookScript = this.getScriptPath('hook-relay.mjs');
    const codexChainScript = this.getScriptPath('codex-notify-chain.mjs');

    // 1. Mount Claude hooks + MCP
    const cSettings = readJsonSafe(this.paths.claudeSettings);
    const hooks = ((cSettings.hooks as Record<string, unknown>) || {}) as Record<string, unknown[]>;
    const ensureHook = (eventName: string, matcher: string | undefined, arg: string) => {
      const list = Array.isArray(hooks[eventName]) ? [...hooks[eventName]] : [];
      const already = list.some(item => JSON.stringify(item).includes('hook-relay.mjs'));
      if (!already) {
        const entry: Record<string, unknown> = {
          hooks: [{ type: 'command', command: `node "${hookScript}" ${arg}` }]
        };
        if (matcher) entry.matcher = matcher;
        list.push(entry);
      }
      hooks[eventName] = list;
    };
    ensureHook('Notification', 'permission_prompt', 'notification');
    ensureHook('UserPromptSubmit', undefined, 'prompt');
    ensureHook('Stop', undefined, 'stop');
    cSettings.hooks = hooks;
    writeFileAtomic(this.paths.claudeSettings, JSON.stringify(cSettings, null, 2));

    const cJson = readJsonSafe(this.paths.claudeJson);
    const cMcps = ((cJson.mcpServers as Record<string, unknown>) || {}) as Record<string, unknown>;
    cMcps['agent-flyout'] = { command: 'node', args: [mcpScript] };
    cJson.mcpServers = cMcps;
    writeFileAtomic(this.paths.claudeJson, JSON.stringify(cJson, null, 2));

    // 2. Mount Codex (preserving original computer-use notify via chain)
    let tomlContent = fs.existsSync(this.paths.codexToml) ? fs.readFileSync(this.paths.codexToml, 'utf8') : '';
    const parsedCodex = readCodexTomlData(tomlContent);
    if (
      Array.isArray(parsedCodex.notify) &&
      parsedCodex.notify.length > 0 &&
      !parsedCodex.notify.join(' ').includes('codex-notify-chain.mjs')
    ) {
      writeFileAtomic(this.getChainedNotifyPath(), JSON.stringify({ notify: parsedCodex.notify }, null, 2));
    }
    tomlContent = setTomlNotifyLine(tomlContent, ['node', codexChainScript]);
    tomlContent = upsertTomlMcpServer(tomlContent, 'agent-flyout', {
      command: 'node',
      args: [mcpScript],
      env: {}
    });
    writeFileAtomic(this.paths.codexToml, tomlContent);

    // 3. Mount Antigravity MCP
    const agyJson = readJsonSafe(this.paths.agyMcpJson);
    const agyMcps = ((agyJson.mcpServers as Record<string, unknown>) || {}) as Record<string, unknown>;
    agyMcps['agent-flyout'] = { command: 'node', args: [mcpScript] };
    agyJson.mcpServers = agyMcps;
    writeFileAtomic(this.paths.agyMcpJson, JSON.stringify(agyJson, null, 2));

    return this.getStatus();
  }

  restoreAll(): MountStatus {
    // 1. Clean Claude settings.json hooks
    if (fs.existsSync(this.paths.claudeSettings)) {
      const cSettings = readJsonSafe(this.paths.claudeSettings);
      if (cSettings.hooks && typeof cSettings.hooks === 'object') {
        const hooks = cSettings.hooks as Record<string, unknown[]>;
        for (const key of Object.keys(hooks)) {
          if (Array.isArray(hooks[key])) {
            hooks[key] = hooks[key].filter(item => !JSON.stringify(item).includes('hook-relay.mjs'));
            if (hooks[key].length === 0) delete hooks[key];
          }
        }
        if (Object.keys(hooks).length === 0) delete cSettings.hooks;
        writeFileAtomic(this.paths.claudeSettings, JSON.stringify(cSettings, null, 2));
      }
    }

    // 2. Clean Claude .claude.json MCP
    if (fs.existsSync(this.paths.claudeJson)) {
      const cJson = readJsonSafe(this.paths.claudeJson);
      if (cJson.mcpServers && typeof cJson.mcpServers === 'object') {
        delete (cJson.mcpServers as Record<string, unknown>)['agent-flyout'];
        writeFileAtomic(this.paths.claudeJson, JSON.stringify(cJson, null, 2));
      }
    }

    // 3. Clean Codex config.toml & restore exact original notify array
    if (fs.existsSync(this.paths.codexToml)) {
      let tomlContent = fs.readFileSync(this.paths.codexToml, 'utf8');
      tomlContent = removeTomlMcpServer(tomlContent, 'agent-flyout');
      const chained = readJsonSafe(this.getChainedNotifyPath()) as { notify?: string[] };
      if (Array.isArray(chained.notify) && chained.notify.length > 0) {
        tomlContent = setTomlNotifyLine(tomlContent, chained.notify);
      } else {
        const parsed = readCodexTomlData(tomlContent);
        if (Array.isArray(parsed.notify) && parsed.notify.join(' ').includes('codex-notify-chain.mjs')) {
          tomlContent = setTomlNotifyLine(tomlContent, null);
        }
      }
      writeFileAtomic(this.paths.codexToml, tomlContent);
    }

    // 4. Clean Antigravity mcp_config.json
    if (fs.existsSync(this.paths.agyMcpJson)) {
      const agyJson = readJsonSafe(this.paths.agyMcpJson);
      if (agyJson.mcpServers && typeof agyJson.mcpServers === 'object') {
        delete (agyJson.mcpServers as Record<string, unknown>)['agent-flyout'];
        writeFileAtomic(this.paths.agyMcpJson, JSON.stringify(agyJson, null, 2));
      }
    }

    return this.getStatus();
  }
}
