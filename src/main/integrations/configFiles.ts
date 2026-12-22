/**
 * Reading and writing files that belong to other programs. Two rules hold everywhere:
 * a file that can't be parsed is never written, and every write leaves a backup behind.
 */
import fs from 'node:fs';
import path from 'node:path';

type Json = Record<string, unknown>;
const KEEP_BACKUPS = 10;

export interface ConfigPaths {
  claudeSettings: string;
  claudeJson: string;
  codexToml: string;
  antigravityMcp: string;
}

export function configPaths(homeDir: string): ConfigPaths {
  return {
    claudeSettings: path.join(homeDir, '.claude', 'settings.json'),
    claudeJson: path.join(homeDir, '.claude.json'),
    codexToml: path.join(homeDir, '.codex', 'config.toml'),
    antigravityMcp: path.join(homeDir, '.gemini', 'config', 'mcp_config.json')
  };
}

export class ConfigError extends Error {}

export function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new ConfigError(`读不了 ${file}：${(err as Error).message}`);
  }
}

export function readJson(file: string): Json {
  const raw = readText(file);
  if (!raw.trim()) return {};
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // reported below
  }
  throw new ConfigError(`${file} 不是有效的 JSON，为避免弄坏它没有做任何修改`);
}

export class ConfigWriter {
  constructor(private readonly backupDir: string) {}

  writeText(file: string, content: string): void {
    const before = readText(file);
    if (before === content) return;
    if (before) this.backup(file, before);
    // Dotfile managers link these files; write through the link instead of replacing it.
    const real = fs.existsSync(file) ? fs.realpathSync(file) : file;
    fs.mkdirSync(path.dirname(real), { recursive: true });
    const tmp = `${real}.${process.pid}.tmp`;
    const mode = fs.existsSync(real) ? fs.statSync(real).mode : undefined;
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.renameSync(tmp, real);
  }

  writeJson(file: string, data: Json): void {
    const before = readText(file);
    const indent = before.match(/^\{\r?\n([ \t]+)/)?.[1] ?? '  ';
    const text = JSON.stringify(data, null, indent) + (before.endsWith('\n') ? '\n' : '');
    this.writeText(file, before.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text);
  }

  private backup(file: string, content: string): void {
    fs.mkdirSync(this.backupDir, { recursive: true });
    const name = path.basename(file).replace(/^\./, '');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace('Z', '');
    fs.writeFileSync(path.join(this.backupDir, `${name}.${stamp}.bak`), content, { mode: 0o600 });
    const old = fs
      .readdirSync(this.backupDir)
      .filter(f => f.startsWith(`${name}.`) && /\.\d{8}-\d+\.\d+\.bak$/.test(f))
      .sort();
    for (const f of old.slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(this.backupDir, f), { force: true });
  }

  lastBackupAtMs(): number | null {
    try {
      const times = fs
        .readdirSync(this.backupDir)
        .filter(f => f.endsWith('.bak'))
        .map(f => fs.statSync(path.join(this.backupDir, f)).mtimeMs);
      return times.length ? Math.max(...times) : null;
    } catch {
      return null;
    }
  }
}
