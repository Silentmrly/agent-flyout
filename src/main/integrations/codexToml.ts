/**
 * Surgical edits to Codex's config.toml. Comments and layout outside the touched block survive,
 * and every edit is verified by parsing the result: nothing but the intended key may have changed.
 */
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'smol-toml';
import { ConfigError } from './configFiles';

type Table = Record<string, unknown>;

export interface CodexConfig {
  notify: string[] | null;
  mcpServers: Record<string, Table>;
}

function parseOrThrow(toml: string): Table {
  try {
    return parse(toml) as Table;
  } catch (err) {
    throw new ConfigError(`Codex 的 config.toml 解析失败，没有做任何修改：${String((err as Error).message).split('\n')[0]}`);
  }
}

export function readCodexConfig(toml: string): CodexConfig {
  const data = parseOrThrow(toml);
  const servers = Object.entries((data.mcp_servers ?? {}) as Table).filter(([, v]) => v && typeof v === 'object');
  return {
    notify: Array.isArray(data.notify) ? data.notify.map(String) : null,
    mcpServers: Object.fromEntries(servers) as Record<string, Table>
  };
}

interface Line {
  text: string;
  /** Starts outside any multi-line string or array, so it is a statement of its own. */
  fresh: boolean;
}

/** Splits into lines while tracking strings and brackets, so text inside a value is never taken for structure. */
function scan(toml: string): Line[] {
  const out: Line[] = [];
  let depth = 0;
  let block: '"""' | "'''" | null = null;
  for (const text of toml.split('\n')) {
    out.push({ text, fresh: depth === 0 && block === null });
    let quote: string | null = null;
    const header = depth === 0 && block === null && /^\s*\[/.test(text);
    for (let i = 0; i < text.length; i++) {
      const three = text.slice(i, i + 3);
      if (block) {
        if (block === '"""' && text[i] === '\\') i++;
        else if (three === block) {
          block = null;
          i += 2;
        }
      } else if (quote) {
        if (quote === '"' && text[i] === '\\') i++;
        else if (text[i] === quote) quote = null;
      } else if (three === '"""' || three === "'''") {
        block = three;
        i += 2;
      } else if (text[i] === '"' || text[i] === "'") quote = text[i];
      else if (text[i] === '#') break;
      else if (!header && (text[i] === '[' || text[i] === '{')) depth++;
      else if (!header && (text[i] === ']' || text[i] === '}')) depth = Math.max(0, depth - 1);
    }
  }
  return out;
}

/** `[a."b.c".d]` → ['a', 'b.c', 'd'] */
function headerPath(text: string): string[] | null {
  const m = text.match(/^\s*\[{1,2}\s*(.+?)\s*\]{1,2}\s*(?:#.*)?$/);
  if (!m) return null;
  const parts = m[1].match(/"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+/g) ?? [];
  return parts.map(p => (p[0] === '"' ? (JSON.parse(p) as string) : p[0] === "'" ? p.slice(1, -1) : p));
}

function verify(before: Table, after: string, change: (expected: Table) => void): string {
  const expected = structuredClone(before);
  change(expected);
  if (!isDeepStrictEqual(normal(parseOrThrow(after)), normal(expected))) {
    throw new ConfigError('Codex 的 config.toml 写法比较特殊，自动修改可能弄错，请手动编辑');
  }
  return after;
}

/** smol-toml returns dates and null-prototype objects; compare by content. An empty mcp_servers equals none. */
function normal(v: Table): unknown {
  const plain = JSON.parse(JSON.stringify(v)) as Table;
  if (plain.mcp_servers && Object.keys(plain.mcp_servers).length === 0) delete plain.mcp_servers;
  return plain;
}

const eolOf = (toml: string) => (toml.includes('\r\n') ? '\r\n' : '\n');

function cutServer(toml: string, name: string): string {
  const lines = scan(toml);
  const keep: string[] = [];
  let skipping = false;
  let held: string[] = [];
  for (const { text, fresh } of lines) {
    const header = fresh ? headerPath(text) : null;
    if (header) {
      const mine = header[0] === 'mcp_servers' && header[1] === name;
      // Comments directly above the next table describe that table, not the one being removed.
      if (skipping && !mine) keep.push(...held);
      held = [];
      skipping = mine;
      if (mine) continue;
    }
    if (!skipping) keep.push(text);
    else if (fresh && /^\s*(#.*)?$/.test(text)) held.push(text);
    else held = [];
  }
  return keep.join('\n');
}

export function removeServer(toml: string, name: string): string {
  const before = parseOrThrow(toml);
  if (!(before.mcp_servers as Table | undefined)?.[name]) return toml;
  return verify(before, cutServer(toml, name), t => delete (t.mcp_servers as Table)[name]);
}

export function putServer(toml: string, name: string, config: Table): string {
  const before = parseOrThrow(toml);
  const eol = eolOf(toml);
  const rest = ((before.mcp_servers as Table | undefined)?.[name] ? cutServer(toml, name) : toml).trimEnd();
  // stringify may emit the bare parent header, which can already exist in the file.
  const block = stringify({ mcp_servers: { [name]: config } })
    .replace(/^\s*\[mcp_servers\]\s*\n/, '')
    .trim()
    .replace(/\n/g, eol);
  const after = `${rest ? rest + eol + eol : ''}${block}${eol}`;
  return verify(before, after, t => {
    t.mcp_servers = { ...((t.mcp_servers as Table) ?? {}), [name]: config };
  });
}

/** `notify` is a top-level key, so it has to stand before the first table. */
export function setNotify(toml: string, notify: string[] | null): string {
  const before = parseOrThrow(toml);
  const eol = eolOf(toml);
  const lines = scan(toml);
  const firstTable = lines.findIndex(l => l.fresh && /^\s*\[/.test(l.text));
  const end = firstTable === -1 ? lines.length : firstTable;
  const text = lines.map(l => l.text.replace(/\r$/, ''));
  const from = lines.findIndex((l, i) => i < end && l.fresh && /^\s*(notify|"notify")\s*=/.test(l.text));
  const line = notify && `notify = [${notify.map(s => JSON.stringify(s)).join(', ')}]`;
  if (from !== -1) {
    let to = from + 1;
    while (to < end && !lines[to].fresh) to++;
    text.splice(from, to - from, ...(line ? [line] : []));
  } else if (line) {
    // After the last top-level statement, before the blank lines and comments that lead into the first table.
    let at = end;
    while (at > 0 && /^\s*(#.*)?$/.test(text[at - 1]) && firstTable !== -1) at--;
    text.splice(at, 0, line, ...(at === end && firstTable !== -1 ? [''] : []));
  }
  return verify(before, text.join(eol), t => {
    if (notify) t.notify = notify;
    else delete t.notify;
  });
}
