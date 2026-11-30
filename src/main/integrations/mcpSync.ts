import fs from 'node:fs';
import type { McpServerConfig, UnifiedMcpEntry } from '../../shared/types';
import { AppDatabase } from '../storage/db';
import { resolveConfigPaths } from './configManager';
import { readCodexTomlData, removeTomlMcpServer, upsertTomlMcpServer } from './tomlEditor';

export type McpTargetAgent = 'claude' | 'codex' | 'antigravity';

function readJsonObj(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  const dir = filePath.replace(/[\\/][^\\/]+$/, '');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function normalizeJsonServer(name: string, raw: Record<string, unknown>): McpServerConfig {
  const env: Record<string, string> = {};
  if (raw.env && typeof raw.env === 'object') {
    for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
      env[k] = String(v ?? '');
    }
  }
  return {
    name,
    command: typeof raw.command === 'string' ? raw.command : '',
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    env,
    url: typeof raw.url === 'string' ? raw.url : undefined
  };
}

export class McpSyncManager {
  private readonly homeDir?: string;

  constructor(private readonly db: AppDatabase, options: { homeDir?: string } = {}) {
    this.homeDir = options.homeDir;
  }

  private getPaths() {
    return resolveConfigPaths({ homeDir: this.homeDir, dataDir: this.db.getDataDir() });
  }

  listUnified(): UnifiedMcpEntry[] {
    const paths = this.getPaths();
    const stash = this.db.getMcpStash();

    const claudeJson = readJsonObj(paths.claudeJson);
    const claudeServers = (claudeJson.mcpServers || {}) as Record<string, Record<string, unknown>>;

    const agyJson = readJsonObj(paths.agyMcpJson);
    const agyServers = (agyJson.mcpServers || {}) as Record<string, Record<string, unknown>>;

    const codexRaw = fs.existsSync(paths.codexToml) ? fs.readFileSync(paths.codexToml, 'utf8') : '';
    const codexServers = readCodexTomlData(codexRaw).mcpServers;

    const allNames = new Set<string>([
      ...Object.keys(claudeServers),
      ...Object.keys(codexServers),
      ...Object.keys(agyServers),
      ...Object.keys(stash.claude || {}),
      ...Object.keys(stash.codex || {}),
      ...Object.keys(stash.antigravity || {})
    ]);

    const entries: UnifiedMcpEntry[] = [];
    for (const name of Array.from(allNames).sort()) {
      const cActive = claudeServers[name] ? normalizeJsonServer(name, claudeServers[name]) : undefined;
      const xActive = codexServers[name] ? { name, ...codexServers[name] } : undefined;
      const aActive = agyServers[name] ? normalizeJsonServer(name, agyServers[name]) : undefined;

      const cStash = stash.claude?.[name];
      const xStash = stash.codex?.[name];
      const aStash = stash.antigravity?.[name];

      const canonical = cActive || xActive || aActive || cStash || xStash || aStash || {
        name,
        command: '',
        args: [],
        env: {}
      };

      entries.push({
        name,
        canonical,
        agents: {
          claude: { enabled: Boolean(cActive), stashed: Boolean(!cActive && cStash), config: cActive || cStash },
          codex: { enabled: Boolean(xActive), stashed: Boolean(!xActive && xStash), config: xActive || xStash },
          antigravity: { enabled: Boolean(aActive), stashed: Boolean(!aActive && aStash), config: aActive || aStash }
        }
      });
    }

    return entries;
  }

  toggleServer(agent: McpTargetAgent, name: string, enable: boolean): UnifiedMcpEntry[] {
    const paths = this.getPaths();
    const stash = this.db.getMcpStash();
    const currentList = this.listUnified();
    const item = currentList.find(e => e.name === name);

    if (agent === 'claude' || agent === 'antigravity') {
      const targetPath = agent === 'claude' ? paths.claudeJson : paths.agyMcpJson;
      const doc = readJsonObj(targetPath);
      const servers = ((doc.mcpServers as Record<string, unknown>) || {}) as Record<string, unknown>;

      if (enable) {
        const cfg = stash[agent]?.[name] || item?.canonical;
        if (cfg) {
          servers[name] = cfg.url
            ? { url: cfg.url, ...(Object.keys(cfg.env).length ? { env: cfg.env } : {}) }
            : { command: cfg.command, args: cfg.args, ...(Object.keys(cfg.env).length ? { env: cfg.env } : {}) };
          doc.mcpServers = servers;
          writeJsonAtomic(targetPath, doc);
          this.db.setMcpStashEntry(agent, name, null);
        }
      } else if (servers[name]) {
        const existing = normalizeJsonServer(name, servers[name] as Record<string, unknown>);
        this.db.setMcpStashEntry(agent, name, existing);
        delete servers[name];
        doc.mcpServers = servers;
        writeJsonAtomic(targetPath, doc);
      }
    } else if (agent === 'codex') {
      let tomlContent = fs.existsSync(paths.codexToml) ? fs.readFileSync(paths.codexToml, 'utf8') : '';
      const parsed = readCodexTomlData(tomlContent);

      if (enable) {
        const cfg = stash.codex?.[name] || item?.canonical;
        if (cfg) {
          tomlContent = upsertTomlMcpServer(tomlContent, name, cfg);
          fs.mkdirSync(pathDir(paths.codexToml), { recursive: true });
          fs.writeFileSync(paths.codexToml, tomlContent, 'utf8');
          this.db.setMcpStashEntry('codex', name, null);
        }
      } else if (parsed.mcpServers[name]) {
        this.db.setMcpStashEntry('codex', name, { name, ...parsed.mcpServers[name] });
        tomlContent = removeTomlMcpServer(tomlContent, name);
        fs.writeFileSync(paths.codexToml, tomlContent, 'utf8');
      }
    }

    return this.listUnified();
  }

  /**
   * "Write once, sync to all three": converts McpServerConfig into Claude JSON,
   * Codex TOML, and Antigravity JSON for selected targets.
   */
  upsertAndSync(
    config: McpServerConfig,
    targets: { claude: boolean; codex: boolean; antigravity: boolean }
  ): UnifiedMcpEntry[] {
    const paths = this.getPaths();

    const jsonEntry = config.url
      ? { url: config.url, ...(Object.keys(config.env).length ? { env: config.env } : {}) }
      : { command: config.command, args: config.args, ...(Object.keys(config.env).length ? { env: config.env } : {}) };

    if (targets.claude) {
      const doc = readJsonObj(paths.claudeJson);
      const servers = ((doc.mcpServers as Record<string, unknown>) || {}) as Record<string, unknown>;
      servers[config.name] = jsonEntry;
      doc.mcpServers = servers;
      writeJsonAtomic(paths.claudeJson, doc);
      this.db.setMcpStashEntry('claude', config.name, null);
    }

    if (targets.antigravity) {
      const doc = readJsonObj(paths.agyMcpJson);
      const servers = ((doc.mcpServers as Record<string, unknown>) || {}) as Record<string, unknown>;
      servers[config.name] = jsonEntry;
      doc.mcpServers = servers;
      writeJsonAtomic(paths.agyMcpJson, doc);
      this.db.setMcpStashEntry('antigravity', config.name, null);
    }

    if (targets.codex) {
      let tomlContent = fs.existsSync(paths.codexToml) ? fs.readFileSync(paths.codexToml, 'utf8') : '';
      tomlContent = upsertTomlMcpServer(tomlContent, config.name, config);
      fs.mkdirSync(pathDir(paths.codexToml), { recursive: true });
      fs.writeFileSync(paths.codexToml, tomlContent, 'utf8');
      this.db.setMcpStashEntry('codex', config.name, null);
    }

    return this.listUnified();
  }

  removeServerEverywhere(name: string): UnifiedMcpEntry[] {
    const paths = this.getPaths();

    for (const [agent, targetPath] of [
      ['claude', paths.claudeJson] as const,
      ['antigravity', paths.agyMcpJson] as const
    ]) {
      if (fs.existsSync(targetPath)) {
        const doc = readJsonObj(targetPath);
        if (doc.mcpServers && typeof doc.mcpServers === 'object') {
          delete (doc.mcpServers as Record<string, unknown>)[name];
          writeJsonAtomic(targetPath, doc);
        }
      }
      this.db.setMcpStashEntry(agent, name, null);
    }

    if (fs.existsSync(paths.codexToml)) {
      const tomlContent = removeTomlMcpServer(fs.readFileSync(paths.codexToml, 'utf8'), name);
      fs.writeFileSync(paths.codexToml, tomlContent, 'utf8');
    }
    this.db.setMcpStashEntry('codex', name, null);

    return this.listUnified();
  }
}

function pathDir(p: string): string {
  return p.replace(/[\\/][^\\/]+$/, '');
}
