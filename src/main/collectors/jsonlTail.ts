import fs from 'node:fs';
import path from 'node:path';

/**
 * Incremental JSONL reader.
 *
 * Agent session logs (Claude `~/.claude/projects/**.jsonl`, Codex
 * `~/.codex/sessions/**.jsonl`) are append-only and can grow to tens of MB.
 * The collectors re-scan them every few seconds while an agent is working,
 * so re-reading every file from byte 0 on the Electron main process stalls
 * the UI. This reader keeps a per-file parse state and only reads the bytes
 * appended since the last call:
 *
 * - unchanged size + mtime -> cached state, no I/O
 * - file grew               -> parse only the new complete lines
 * - file shrank / replaced  -> start over from byte 0
 *
 * Only complete lines (terminated by `\n`) are consumed. A final line without
 * a newline is consumed only if it already parses as JSON; a half-written
 * tail is retried on the next call, so multi-byte UTF-8 characters and
 * partially flushed rows are never lost.
 */
export interface JsonlFileMeta {
  path: string;
  mtimeMs: number;
}

interface Entry<S> {
  offset: number;
  size: number;
  mtimeMs: number;
  state: S;
}

const CHUNK_BYTES = 4 * 1024 * 1024;

export class JsonlTailCache<S> {
  private readonly entries = new Map<string, Entry<S>>();

  constructor(
    private readonly createState: () => S,
    private readonly onRow: (state: S, row: Record<string, unknown>, file: JsonlFileMeta) => void
  ) {}

  /** Parse (incrementally) and return the accumulated state for one file. */
  read(filePath: string, stat: { size: number; mtimeMs: number }): S {
    let entry = this.entries.get(filePath);
    if (entry && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) {
      return entry.state;
    }
    if (!entry || stat.size < entry.offset) {
      entry = { offset: 0, size: 0, mtimeMs: 0, state: this.createState() };
    }

    const meta: JsonlFileMeta = { path: filePath, mtimeMs: stat.mtimeMs };
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      let carry = Buffer.alloc(0);
      let pos = entry.offset;
      while (pos < stat.size) {
        const want = Math.min(CHUNK_BYTES, stat.size - pos);
        const chunk = Buffer.allocUnsafe(want);
        const got = fs.readSync(fd, chunk, 0, want, pos);
        if (got <= 0) break;
        pos += got;
        const buf = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, got)]) : chunk.subarray(0, got);
        const lastNl = buf.lastIndexOf(0x0a);
        if (lastNl < 0) {
          carry = Buffer.from(buf);
          continue;
        }
        this.consume(entry.state, buf.subarray(0, lastNl + 1).toString('utf8'), meta);
        carry = Buffer.from(buf.subarray(lastNl + 1));
        // offset = end of the last fully consumed line
        entry.offset = pos - carry.length;
      }
      if (carry.length > 0 && this.consumeTailIfComplete(entry.state, carry.toString('utf8'), meta)) {
        entry.offset += carry.length;
      }
    } catch {
      // unreadable right now (locked/rotating): keep whatever we had
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      return entry.state;
    }
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }

    // Only remember size/mtime once everything up to `size` has been consumed;
    // otherwise the next call must come back for the unfinished tail.
    entry.size = entry.offset >= stat.size ? stat.size : -1;
    entry.mtimeMs = stat.mtimeMs;
    this.entries.set(filePath, entry);
    return entry.state;
  }

  /** Forget files that are no longer part of the scan window. */
  retainOnly(livePaths: Set<string>): void {
    for (const key of Array.from(this.entries.keys())) {
      if (!livePaths.has(key)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private consumeTailIfComplete(state: S, text: string, meta: JsonlFileMeta): boolean {
    const trimmed = text.trim();
    if (!trimmed) return true;
    let row: unknown;
    try {
      row = JSON.parse(trimmed);
    } catch {
      return false; // still being written
    }
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      this.onRow(state, row as Record<string, unknown>, meta);
    }
    return true;
  }

  private consume(state: S, text: string, meta: JsonlFileMeta): void {
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: unknown;
      try {
        row = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        this.onRow(state, row as Record<string, unknown>, meta);
      }
    }
  }
}

/** Every `*.jsonl` under `dir` (recursively) modified at or after `cutoffMs`. */
export function listRecentJsonlFiles(
  dir: string,
  cutoffMs: number,
  out: Array<{ path: string; mtimeMs: number; size: number }> = []
): Array<{ path: string; mtimeMs: number; size: number }> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listRecentJsonlFiles(full, cutoffMs, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) {
          out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // ignore
      }
    }
  }
  return out;
}
