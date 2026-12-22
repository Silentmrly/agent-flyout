import fs from 'node:fs';
import path from 'node:path';
import { WORKER_IDS, type WorkerId } from '../../shared/agents';
import type { MountStatus, MountTarget } from '../../shared/domain';
import { findOnPath } from '../collab/runners';
import { configPaths, readJson, readText, type ConfigPaths, type ConfigWriter } from './configFiles';
import { putServer, readCodexConfig, removeServer, setNotify } from './codexToml';

const SERVER = 'agent-flyout';
const MCP = 'mcp-server.mjs';
const HOOK = 'hook-relay.mjs';
const NOTIFY = 'codex-notify-chain.mjs';

const HOOKS: Array<{ event: string; matcher?: string; arg: string }> = [
  { event: 'Notification', matcher: 'permission_prompt', arg: 'notification' },
  { event: 'UserPromptSubmit', arg: 'prompt' },
  { event: 'Stop', arg: 'stop' }
];

type Json = Record<string, unknown>;
type HookGroups = Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>;

/** Connects the three agents to the hub, and takes every trace out again. */
export class Mounts {
  private readonly paths: ConfigPaths;
  private readonly binDir: string;
  private readonly chainFile: string;
  private cached: MountStatus | null = null;

  constructor(
    private readonly writer: ConfigWriter,
    private readonly options: { homeDir: string; dataDir: string; scriptsDir: string }
  ) {
    this.paths = configPaths(options.homeDir);
    // The portable build unpacks to a new temp folder on every start, so configs must never point there.
    this.binDir = path.join(options.dataDir, 'bin');
    this.chainFile = path.join(options.dataDir, 'backups', 'codex-chained-notify.json');
    if (fs.existsSync(this.binDir)) this.installScripts();
  }

  private script(name: string): string {
    return path.join(this.binDir, name);
  }

  private installScripts(): void {
    fs.mkdirSync(this.binDir, { recursive: true });
    for (const name of [MCP, HOOK, NOTIFY]) {
      fs.copyFileSync(path.join(this.options.scriptsDir, name), this.script(name));
    }
  }

  private get server(): Json {
    return { command: 'node', args: [this.script(MCP)] };
  }

  /* -------------------------------------------------------------- status */

  status(): MountStatus {
    return (this.cached ??= {
      targets: WORKER_IDS.map(a => this.inspect(a)),
      nodeAvailable: findOnPath('node') !== null,
      lastBackupAtMs: this.writer.lastBackupAtMs(),
      chainedNotify: this.chained()
    });
  }

  /** Configs are also edited by other programs. */
  refresh(): MountStatus {
    this.cached = null;
    return this.status();
  }

  private inspect(agent: WorkerId): MountTarget {
    const files = {
      claude: [this.paths.claudeJson, this.paths.claudeSettings],
      codex: [this.paths.codexToml],
      antigravity: [this.paths.antigravityMcp]
    }[agent];
    try {
      const parts = this.parts(agent);
      const state = parts.every(p => p === 'ok') ? 'mounted' : parts.every(p => p === 'none') ? 'absent' : 'outdated';
      return {
        agent,
        files,
        state,
        ...(state === 'outdated' ? { detail: '配置不完整，或指向旧位置，重新接入即可修复' } : {})
      };
    } catch (err) {
      return { agent, files, state: 'blocked', detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private parts(agent: WorkerId): Array<'ok' | 'old' | 'none'> {
    const check = (text: string, name: string) =>
      !text.includes(name) ? 'none' : text.includes(this.script(name)) ? 'ok' : ('old' as const);
    const server = (raw: unknown) => {
      const args = (raw as { args?: unknown } | undefined)?.args;
      return check(Array.isArray(args) ? args.join(' ') : '', MCP);
    };
    if (agent === 'codex') {
      const c = readCodexConfig(readText(this.paths.codexToml));
      return [server(c.mcpServers[SERVER]), check((c.notify ?? []).join(' '), NOTIFY)];
    }
    if (agent === 'antigravity') {
      return [server((readJson(this.paths.antigravityMcp).mcpServers as Json | undefined)?.[SERVER])];
    }
    const groups = (readJson(this.paths.claudeSettings).hooks ?? {}) as HookGroups;
    return [
      server((readJson(this.paths.claudeJson).mcpServers as Json | undefined)?.[SERVER]),
      ...HOOKS.map(h => check(commandsOf(groups[h.event]).join(' '), HOOK))
    ];
  }

  private chained(): string[] | null {
    try {
      const { notify } = JSON.parse(fs.readFileSync(this.chainFile, 'utf8')) as { notify?: unknown };
      return Array.isArray(notify) && notify.length ? notify.map(String) : null;
    } catch {
      return null;
    }
  }

  /* --------------------------------------------------------------- mount */

  mount(agents: WorkerId[] = WORKER_IDS): MountStatus {
    this.installScripts();
    this.each(agents, agent => {
      if (agent === 'claude') this.mountClaude();
      else if (agent === 'codex') this.mountCodex();
      else this.editServer(this.paths.antigravityMcp, this.server);
    });
    return this.refresh();
  }

  unmount(agents: WorkerId[] = WORKER_IDS): MountStatus {
    this.each(agents, agent => {
      if (agent === 'claude') {
        this.editServer(this.paths.claudeJson, null);
        this.editHooks(false);
      } else if (agent === 'codex') this.unmountCodex();
      else this.editServer(this.paths.antigravityMcp, null);
    });
    return this.refresh();
  }

  /** One agent's broken config must not keep the others from being connected. */
  private each(agents: WorkerId[], fn: (agent: WorkerId) => void): void {
    const errors: string[] = [];
    for (const agent of agents) {
      try {
        fn(agent);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    this.cached = null;
    if (errors.length) throw new Error(errors.join('\n'));
  }

  private editServer(file: string, server: Json | null): void {
    const doc = readJson(file);
    const servers = { ...((doc.mcpServers as Json) ?? {}) };
    if (server) servers[SERVER] = server;
    else if (SERVER in servers) delete servers[SERVER];
    else return;
    this.writer.writeJson(file, { ...doc, mcpServers: servers });
  }

  private mountClaude(): void {
    readJson(this.paths.claudeSettings); // both files must be healthy before either is touched
    this.editServer(this.paths.claudeJson, this.server);
    this.editHooks(true);
  }

  private editHooks(add: boolean): void {
    const doc = readJson(this.paths.claudeSettings);
    const groups = { ...((doc.hooks as HookGroups) ?? {}) };
    for (const event of Object.keys(groups)) {
      if (!Array.isArray(groups[event])) continue;
      // Take out our commands only; a group may also hold the user's own.
      groups[event] = groups[event]
        .map(g => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter(h => !h.command?.includes(HOOK)) } : g))
        .filter(g => !Array.isArray(g?.hooks) || g.hooks.length > 0);
      if (groups[event].length === 0) delete groups[event];
    }
    if (add) {
      for (const { event, matcher, arg } of HOOKS) {
        groups[event] = [
          ...(groups[event] ?? []),
          {
            ...(matcher ? { matcher } : {}),
            hooks: [{ type: 'command', command: `node "${this.script(HOOK)}" ${arg}` } as { command: string }]
          }
        ];
      }
    }
    const { hooks: _, ...rest } = doc;
    this.writer.writeJson(this.paths.claudeSettings, Object.keys(groups).length ? { ...rest, hooks: groups } : rest);
  }

  private mountCodex(): void {
    let toml = readText(this.paths.codexToml);
    const { notify } = readCodexConfig(toml);
    if (notify?.length && !notify.join(' ').includes(NOTIFY)) {
      // Codex allows a single notify program. Remember the user's so ours can call it too.
      fs.mkdirSync(path.dirname(this.chainFile), { recursive: true });
      fs.writeFileSync(this.chainFile, JSON.stringify({ notify }, null, 2));
    }
    toml = setNotify(toml, ['node', this.script(NOTIFY)]);
    this.writer.writeText(this.paths.codexToml, putServer(toml, SERVER, this.server));
  }

  private unmountCodex(): void {
    let toml = readText(this.paths.codexToml);
    if (!toml) return;
    toml = removeServer(toml, SERVER);
    // If the user has changed notify since, theirs stays.
    if ((readCodexConfig(toml).notify ?? []).join(' ').includes(NOTIFY)) toml = setNotify(toml, this.chained());
    this.writer.writeText(this.paths.codexToml, toml);
  }
}

function commandsOf(groups: HookGroups[string] | undefined): string[] {
  return Array.isArray(groups) ? groups.flatMap(g => (g?.hooks ?? []).map(h => h.command ?? '')) : [];
}
