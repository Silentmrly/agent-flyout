import { WORKER_IDS, type WorkerId } from '../../shared/agents';
import type { McpAgentSlot, McpEntry, McpReport, McpServerConfig } from '../../shared/domain';
import type { Database } from '../storage/database';
import { configPaths, readJson, readText, type ConfigPaths, type ConfigWriter } from './configFiles';
import { putServer, readCodexConfig, removeServer } from './codexToml';

/** An entry exactly as the agent's own config has it, including keys we know nothing about. */
type Native = Record<string, unknown>;
type Servers = Record<string, Native>;

const strings = (v: unknown): Record<string, string> =>
  v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x ?? '')])) : {};

export function fromNative(name: string, raw: Native): McpServerConfig {
  const url = raw.url ?? raw.serverUrl;
  const headers = strings(raw.headers ?? raw.http_headers);
  return {
    name,
    command: typeof raw.command === 'string' ? raw.command : '',
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    env: strings(raw.env),
    ...(typeof url === 'string' && url ? { url } : {}),
    ...(Object.keys(headers).length ? { headers } : {})
  };
}

const KNOWN = ['type', 'command', 'args', 'env', 'url', 'serverUrl', 'headers', 'http_headers', 'disabled', 'enabled'];

/** Each agent spells a server its own way, remote ones most of all. `base` supplies keys to carry over. */
export function toNative(agent: WorkerId, c: McpServerConfig, base: Native = {}): Native {
  const extra = Object.fromEntries(Object.entries(base).filter(([k]) => !KNOWN.includes(k)));
  const env = Object.keys(c.env).length ? { env: c.env } : {};
  if (!c.url) {
    return { ...(base.type === 'stdio' ? { type: 'stdio' } : {}), command: c.command, args: c.args, ...env, ...extra };
  }
  const headers = c.headers && Object.keys(c.headers).length ? c.headers : null;
  if (agent === 'codex') return { url: c.url, ...(headers ? { http_headers: headers } : {}), ...extra };
  if (agent === 'antigravity') return { serverUrl: c.url, ...(headers ? { headers } : {}), ...extra };
  return { type: base.type === 'sse' ? 'sse' : 'http', url: c.url, ...(headers ? { headers } : {}), ...extra };
}

const isOff = (raw: Native): boolean => raw.disabled === true || raw.enabled === false;

function switchedOn(raw: Native): Native {
  const { disabled: _d, enabled: _e, ...rest } = raw;
  return rest;
}

/** One view over three config formats. Switching a server off parks the original entry, byte for byte. */
export class McpServers {
  private readonly paths: ConfigPaths;

  constructor(
    private readonly db: Database,
    private readonly writer: ConfigWriter,
    homeDir: string
  ) {
    this.paths = configPaths(homeDir);
  }

  /* --------------------------------------------------------- raw access */

  private fileOf(agent: 'claude' | 'antigravity'): string {
    return agent === 'claude' ? this.paths.claudeJson : this.paths.antigravityMcp;
  }

  private read(agent: WorkerId): Servers {
    if (agent === 'codex') return readCodexConfig(readText(this.paths.codexToml)).mcpServers;
    const servers = readJson(this.fileOf(agent)).mcpServers;
    return servers && typeof servers === 'object' ? ({ ...servers } as Servers) : {};
  }

  private write(agent: WorkerId, name: string, raw: Native | null): void {
    if (agent === 'codex') {
      const toml = readText(this.paths.codexToml);
      this.writer.writeText(this.paths.codexToml, raw ? putServer(toml, name, raw) : removeServer(toml, name));
      return;
    }
    const doc = readJson(this.fileOf(agent));
    const servers = { ...((doc.mcpServers as Servers) ?? {}) };
    if (raw) servers[name] = raw;
    else if (name in servers) delete servers[name];
    else return;
    this.writer.writeJson(this.fileOf(agent), { ...doc, mcpServers: servers });
  }

  private parked(): Record<WorkerId, Servers> {
    const stored = this.db.getKv<Record<WorkerId, Servers>>('mcpParked');
    if (stored) return stored;
    // v0.1 stashed a simplified copy.
    const old = this.db.getKv<Partial<Record<WorkerId, Record<string, McpServerConfig>>>>('mcpStash') ?? {};
    return Object.fromEntries(
      WORKER_IDS.map(a => [
        a,
        Object.fromEntries(Object.entries(old[a] ?? {}).map(([n, c]) => [n, toNative(a, { ...c, env: c.env ?? {}, args: c.args ?? [] })]))
      ])
    ) as Record<WorkerId, Servers>;
  }

  private park(agent: WorkerId, name: string, raw: Native | null): void {
    const all = this.parked();
    if (raw) all[agent][name] = raw;
    else delete all[agent][name];
    this.db.setKv('mcpParked', all);
  }

  /* ---------------------------------------------------------- operations */

  report(): McpReport {
    const parked = this.parked();
    const problems: McpReport['problems'] = {};
    const live = {} as Record<WorkerId, Servers>;
    for (const agent of WORKER_IDS) {
      try {
        live[agent] = this.read(agent);
      } catch (err) {
        live[agent] = {};
        problems[agent] = err instanceof Error ? err.message : String(err);
      }
    }
    const names = new Set(WORKER_IDS.flatMap(a => [...Object.keys(live[a]), ...Object.keys(parked[a])]));
    const entries = [...names].sort((a, b) => a.localeCompare(b)).map((name): McpEntry => {
      const slot = (a: WorkerId): McpAgentSlot => {
        const raw = live[a][name];
        return { state: raw ? (isOff(raw) ? 'parked' : 'on') : parked[a][name] ? 'parked' : 'absent' };
      };
      const source = WORKER_IDS.map(a => live[a][name]).find(Boolean) ?? WORKER_IDS.map(a => parked[a][name]).find(Boolean)!;
      return {
        name,
        config: fromNative(name, source),
        slots: { claude: slot('claude'), codex: slot('codex'), antigravity: slot('antigravity') }
      };
    });
    return { entries, problems };
  }

  toggle(agent: WorkerId, name: string, on: boolean): McpReport {
    const current = this.read(agent)[name];
    if (on) {
      if (current && !isOff(current)) return this.report();
      const own = current ?? this.parked()[agent][name];
      const raw = own ? switchedOn(own) : null;
      const entry = this.report().entries.find(e => e.name === name);
      if (!raw && !entry) throw new Error(`没有找到 ${name} 的配置`);
      this.write(agent, name, raw ?? toNative(agent, entry!.config));
      this.park(agent, name, null);
    } else if (current) {
      this.park(agent, name, current);
      this.write(agent, name, null);
    }
    return this.report();
  }

  /** Writes one definition in each target's own dialect, keeping extra keys the target already had. */
  save(config: McpServerConfig, targets: WorkerId[]): McpReport {
    const name = config.name.trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error('名称只能用字母、数字、点、横线和下划线');
    if (!config.url && !config.command.trim()) throw new Error('需要填写启动命令或网址');
    if (config.url && !/^https?:\/\//i.test(config.url)) throw new Error('网址要以 http:// 或 https:// 开头');
    // Check every target first, so a broken file can't leave the servers half in sync.
    const existing = new Map(targets.map(a => [a, this.read(a)[name] ?? this.parked()[a][name]]));
    for (const agent of targets) {
      this.write(agent, name, toNative(agent, { ...config, name }, existing.get(agent)));
      this.park(agent, name, null);
    }
    return this.report();
  }

  remove(name: string): McpReport {
    for (const agent of WORKER_IDS) {
      if (this.read(agent)[name]) this.write(agent, name, null);
      this.park(agent, name, null);
    }
    return this.report();
  }
}
