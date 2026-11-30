import { parse as parseToml } from 'smol-toml';

export interface ParsedCodexToml {
  notify?: string[];
  mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string>; url?: string }>;
}

export function readCodexTomlData(tomlContent: string): ParsedCodexToml {
  if (!tomlContent.trim()) return { mcpServers: {} };
  const parsed = parseToml(tomlContent) as Record<string, unknown>;
  const notify = Array.isArray(parsed.notify) ? parsed.notify.map(String) : undefined;
  const rawMcp = (parsed.mcp_servers || {}) as Record<string, Record<string, unknown>>;
  const mcpServers: ParsedCodexToml['mcpServers'] = {};

  for (const [name, cfg] of Object.entries(rawMcp)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const envObj: Record<string, string> = {};
    if (cfg.env && typeof cfg.env === 'object') {
      for (const [k, v] of Object.entries(cfg.env as Record<string, unknown>)) {
        envObj[k] = String(v ?? '');
      }
    }
    mcpServers[name] = {
      command: typeof cfg.command === 'string' ? cfg.command : '',
      args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
      env: envObj,
      url: typeof cfg.url === 'string' ? cfg.url : undefined
    };
  }
  return { notify, mcpServers };
}

function escapeTomlString(str: string): string {
  return JSON.stringify(str);
}

export function formatTomlArray(items: string[]): string {
  return `[ ${items.map(escapeTomlString).join(', ')} ]`;
}

/**
 * Surgically replaces or inserts the top-level `notify = [...]` line
 * while preserving every comment and section elsewhere in config.toml.
 */
export function setTomlNotifyLine(tomlContent: string, newNotify: string[] | null): string {
  const lines = tomlContent.split(/\r?\n/);
  const eol = tomlContent.includes('\r\n') ? '\r\n' : '\n';

  // Find index of first [section] header
  let firstSectionIdx = lines.findIndex(l => /^\s*\[/.test(l));
  if (firstSectionIdx === -1) firstSectionIdx = lines.length;

  // Locate existing top-level notify assignment (could span lines if multi-line array)
  let notifyStart = -1;
  let notifyEnd = -1;
  for (let i = 0; i < firstSectionIdx; i++) {
    if (/^\s*notify\s*=/.test(lines[i])) {
      notifyStart = i;
      let bracketBalance = 0;
      for (let j = i; j < firstSectionIdx; j++) {
        for (const ch of lines[j]) {
          if (ch === '[') bracketBalance++;
          else if (ch === ']') bracketBalance--;
        }
        notifyEnd = j;
        if (bracketBalance <= 0 && lines[j].includes(']')) break;
      }
      break;
    }
  }

  if (newNotify === null) {
    if (notifyStart !== -1) {
      lines.splice(notifyStart, notifyEnd - notifyStart + 1);
    }
    return lines.join(eol);
  }

  const replacement = `notify = ${formatTomlArray(newNotify)}`;
  if (notifyStart !== -1) {
    lines.splice(notifyStart, notifyEnd - notifyStart + 1, replacement);
  } else {
    lines.splice(firstSectionIdx, 0, replacement);
  }
  return lines.join(eol);
}

/**
 * Removes [mcp_servers.<name>] and [mcp_servers.<name>.env] sections losslessly
 * without disturbing any other TOML sections or comments.
 */
export function removeTomlMcpServer(tomlContent: string, name: string): string {
  const eol = tomlContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = tomlContent.split(/\r?\n/);
  const out: string[] = [];

  const isTargetHeader = (line: string): boolean => {
    const m = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (!m) return false;
    const header = m[1].trim();
    const quoted = `"${name}"`;
    return (
      header === `mcp_servers.${name}` ||
      header === `mcp_servers.${quoted}` ||
      header === `mcp_servers.${name}.env` ||
      header === `mcp_servers.${quoted}.env`
    );
  };

  let skipping = false;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      skipping = isTargetHeader(line);
      if (skipping) continue;
    }
    if (!skipping) {
      out.push(line);
    }
  }

  return out.join(eol).replace(/(\r?\n){3,}$/, eol);
}

/**
 * Sets or updates [mcp_servers.<name>] (and optional .env) in config.toml.
 */
export function upsertTomlMcpServer(
  tomlContent: string,
  name: string,
  config: { command: string; args: string[]; env: Record<string, string>; url?: string }
): string {
  const cleaned = removeTomlMcpServer(tomlContent, name).trimEnd();
  const eol = tomlContent.includes('\r\n') ? '\r\n' : '\n';
  const keyExpr = /^[a-zA-Z0-9_-]+$/.test(name) ? name : JSON.stringify(name);

  const block: string[] = [`[mcp_servers.${keyExpr}]`];
  if (config.url) {
    block.push(`url = ${escapeTomlString(config.url)}`);
  } else {
    block.push(`command = ${escapeTomlString(config.command)}`);
    if (config.args.length > 0) {
      block.push(`args = ${formatTomlArray(config.args)}`);
    }
  }

  const envEntries = Object.entries(config.env || {});
  if (envEntries.length > 0) {
    block.push(`[mcp_servers.${keyExpr}.env]`);
    for (const [k, v] of envEntries) {
      const ek = /^[a-zA-Z0-9_]+$/.test(k) ? k : JSON.stringify(k);
      block.push(`${ek} = ${escapeTomlString(v)}`);
    }
  }

  return (cleaned ? `${cleaned}${eol}${eol}` : '') + block.join(eol) + eol;
}
