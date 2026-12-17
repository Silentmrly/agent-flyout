import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentId,
  AppSettings,
  CollabChannel,
  CollabMessage,
  McpServerConfig,
  PromptTemplate
} from '../../shared/types';

export const DEFAULT_SETTINGS: AppSettings = {
  scale: 1,
  theme: 'system',
  enabledAgents: {
    claude: true,
    codex: true,
    antigravity: true,
    dsh: false
  },
  showDshBadge: false,
  edgeDockEnabled: true,
  soundOnApproval: true,
  fullscreenAutoHide: true,
  autoStart: false,
  clickThrough: false,
  pinned: false,
  edgeDocked: 'none',
  capsulePosition: null,
  claude5hBudgetTokens: 25_000_000,
  claude7dBudgetTokens: 150_000_000,
  dshCeilingCny: 50,
  enabledModules: ['overview', 'collab', 'launcher', 'mcp-switchboard', 'git-glance', 'net-health'],
  moduleOrder: ['overview', 'collab', 'launcher', 'mcp-switchboard', 'git-glance', 'net-health'],
  activeWorkspace: null
};

export const DEFAULT_PROMPTS: PromptTemplate[] = [
  {
    id: 'review-diff',
    title: '交叉代码审查',
    category: 'Review',
    body: '请作为只读参谋审查当前变更的正确性、边界条件、并发风险和性能隐患，直接指出最关键的问题并给出最小改动建议。'
  },
  {
    id: 'triage-error',
    title: '报错根因定位',
    category: 'Debug',
    body: '请结合报错日志和上下文分析直接根因、复现路径，并给出验证步骤与修复方案。'
  },
  {
    id: 'consult-arch',
    title: '多端方案会诊',
    category: 'Design',
    body: '请对当前技术方案进行反方压力测试：有哪些隐藏假设、失败模式和更简洁的替代方案？'
  }
];

/** Newest messages kept in memory (and in the JSON fallback) per channel. */
const CACHED_MESSAGES_PER_CHANNEL = 300;
/** Newest messages kept in SQLite per channel; older ones are pruned at startup. */
const DISK_MESSAGES_PER_CHANNEL = 2000;

export function capMessagesPerChannel<T extends { channelId: string }>(
  messages: T[],
  perChannel = CACHED_MESSAGES_PER_CHANNEL
): T[] {
  const seen = new Map<string, number>();
  const keptReversed: T[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const n = seen.get(m.channelId) ?? 0;
    if (n >= perChannel) continue;
    seen.set(m.channelId, n + 1);
    keptReversed.push(m);
  }
  return keptReversed.reverse();
}

interface JsonDbPayload {
  settings: AppSettings;
  channels: Record<string, CollabChannel>;
  messages: CollabMessage[];
  mcpStash: Record<string, Record<string, McpServerConfig>>; // agent -> name -> config
  prompts: PromptTemplate[];
}

export function normalizeAppSettings(
  raw: Partial<AppSettings>,
  fallbackAgents?: Record<AgentId, boolean>
): AppSettings {
  const merged = { ...DEFAULT_SETTINGS, ...raw };
  let enabledAgents: Record<AgentId, boolean>;
  if (raw.enabledAgents && typeof raw.enabledAgents === 'object') {
    enabledAgents = {
      claude: Boolean(raw.enabledAgents.claude),
      codex: Boolean(raw.enabledAgents.codex),
      antigravity: Boolean(raw.enabledAgents.antigravity),
      dsh: Boolean(raw.enabledAgents.dsh)
    };
  } else {
    enabledAgents = {
      claude: true,
      codex: true,
      antigravity: true,
      dsh: Boolean(merged.showDshBadge)
    };
  }

  if (!enabledAgents.claude && !enabledAgents.codex && !enabledAgents.antigravity && !enabledAgents.dsh) {
    if (
      fallbackAgents &&
      (fallbackAgents.claude || fallbackAgents.codex || fallbackAgents.antigravity || fallbackAgents.dsh)
    ) {
      enabledAgents = { ...fallbackAgents };
    } else {
      enabledAgents = { ...enabledAgents, claude: true };
    }
  }

  return {
    ...merged,
    enabledAgents,
    showDshBadge: enabledAgents.dsh,
    edgeDockEnabled: typeof raw.edgeDockEnabled === 'boolean' ? raw.edgeDockEnabled : DEFAULT_SETTINGS.edgeDockEnabled
  };
}

function createInitialPayload(): JsonDbPayload {
  return {
    settings: { ...DEFAULT_SETTINGS },
    channels: {
      '#global': {
        id: '#global',
        name: '#全局',
        workspacePath: null,
        unreadCount: 0,
        lastMessageAtMs: Date.now()
      }
    },
    messages: [],
    mcpStash: { claude: {}, codex: {}, antigravity: {} },
    prompts: [...DEFAULT_PROMPTS]
  };
}

/**
 * Persistence store using built-in node:sqlite when available in runtime,
 * with transparent atomic JSON fallback so native C++ bindings are never needed.
 */
export class AppDatabase {
  private readonly baseDir: string;
  private readonly jsonFallbackPath: string;
  private readonly sqlitePath: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private sqliteDb: any = null;
  private cache: JsonDbPayload;

  constructor(baseDir?: string) {
    this.baseDir = baseDir || path.join(os.homedir(), '.agent-flyout');
    fs.mkdirSync(this.baseDir, { recursive: true });
    this.jsonFallbackPath = path.join(this.baseDir, 'state.json');
    this.sqlitePath = path.join(this.baseDir, 'flyout.sqlite');
    this.cache = createInitialPayload();
    this.init();
  }

  getDataDir(): string {
    return this.baseDir;
  }

  private init(): void {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { DatabaseSync } = require('node:sqlite');
      this.sqliteDb = new DatabaseSync(this.sqlitePath);
      this.sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS kv_store (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS collab_channels (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          workspace_path TEXT,
          unread_count INTEGER NOT NULL DEFAULT 0,
          last_message_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS collab_messages (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          sender TEXT NOT NULL,
          target_agent TEXT,
          kind TEXT NOT NULL,
          content TEXT NOT NULL,
          redacted_count INTEGER NOT NULL DEFAULT 0,
          request_reply INTEGER NOT NULL DEFAULT 0,
          allow_write INTEGER NOT NULL DEFAULT 0,
          auto_turn_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          chain_id TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_channel_time
          ON collab_messages(channel_id, created_at_ms);
      `);
      this.loadFromSqlite();
      return;
    } catch {
      this.sqliteDb = null;
    }

    this.loadFromJson();
  }

  private loadFromSqlite(): void {
    if (!this.sqliteDb) return;
    const getKv = (k: string) => {
      const row = this.sqliteDb.prepare('SELECT value FROM kv_store WHERE key = ?').get(k);
      if (!row?.value) return null;
      try {
        return JSON.parse(String(row.value));
      } catch {
        return null;
      }
    };

    const storedSettings = getKv('settings');
    if (storedSettings && typeof storedSettings === 'object') {
      this.cache.settings = normalizeAppSettings(storedSettings);
    }
    const storedStash = getKv('mcpStash');
    if (storedStash && typeof storedStash === 'object') {
      this.cache.mcpStash = {
        claude: storedStash.claude || {},
        codex: storedStash.codex || {},
        antigravity: storedStash.antigravity || {}
      };
    }
    const storedPrompts = getKv('prompts');
    if (Array.isArray(storedPrompts) && storedPrompts.length > 0) {
      this.cache.prompts = storedPrompts;
    }

    const channels = this.sqliteDb.prepare('SELECT * FROM collab_channels').all();
    for (const row of channels) {
      this.cache.channels[row.id] = {
        id: row.id,
        name: row.name,
        workspacePath: row.workspace_path || null,
        unreadCount: Number(row.unread_count) || 0,
        lastMessageAtMs: Number(row.last_message_at_ms) || Date.now()
      };
    }
    this.ensureChannel('#global', '#全局', null);

    // Keep the on-disk history bounded, then load the newest messages of
    // *each* channel. A single global LIMIT let one busy channel push every
    // other channel's history out of view.
    try {
      this.sqliteDb
        .prepare(
          `DELETE FROM collab_messages WHERE id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY created_at_ms DESC) AS rn
               FROM collab_messages
             ) WHERE rn > ?
           )`
        )
        .run(DISK_MESSAGES_PER_CHANNEL);
    } catch {
      // window functions unavailable: skip pruning, never block startup
    }
    let msgs: Record<string, unknown>[];
    try {
      msgs = this.sqliteDb
        .prepare(
          `SELECT * FROM (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY created_at_ms DESC) AS rn
             FROM collab_messages
           ) WHERE rn <= ? ORDER BY created_at_ms ASC`
        )
        .all(CACHED_MESSAGES_PER_CHANNEL);
    } catch {
      msgs = this.sqliteDb
        .prepare('SELECT * FROM collab_messages ORDER BY created_at_ms DESC LIMIT 300')
        .all()
        .reverse();
    }
    this.cache.messages = msgs.map((r: Record<string, unknown>) => ({
      id: String(r.id),
      channelId: String(r.channel_id),
      sender: String(r.sender) as CollabMessage['sender'],
      targetAgent: (r.target_agent ? String(r.target_agent) : null) as CollabMessage['targetAgent'],
      kind: String(r.kind) as CollabMessage['kind'],
      content: String(r.content),
      redactedCount: Number(r.redacted_count) || 0,
      requestReply: Boolean(r.request_reply),
      allowWrite: Boolean(r.allow_write),
      autoTurnCount: Number(r.auto_turn_count) || 0,
      status: String(r.status) as CollabMessage['status'],
      createdAtMs: Number(r.created_at_ms) || Date.now(),
      chainId: String(r.chain_id)
    }));
  }

  private loadFromJson(): void {
    try {
      if (fs.existsSync(this.jsonFallbackPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.jsonFallbackPath, 'utf8'));
        this.cache = {
          settings: normalizeAppSettings(parsed.settings || {}),
          channels: { ...createInitialPayload().channels, ...(parsed.channels || {}) },
          messages: Array.isArray(parsed.messages) ? capMessagesPerChannel(parsed.messages) : [],
          mcpStash: {
            claude: parsed.mcpStash?.claude || {},
            codex: parsed.mcpStash?.codex || {},
            antigravity: parsed.mcpStash?.antigravity || {}
          },
          prompts: Array.isArray(parsed.prompts) && parsed.prompts.length > 0 ? parsed.prompts : [...DEFAULT_PROMPTS]
        };
      }
    } catch {
      // Don't let the next save silently overwrite a file we couldn't parse:
      // keep it aside so settings and history can still be recovered by hand.
      try {
        fs.renameSync(this.jsonFallbackPath, `${this.jsonFallbackPath}.corrupt-${Date.now()}`);
      } catch {
        // ignore
      }
      this.cache = createInitialPayload();
    }
  }

  private persistKv(key: string, val: unknown): void {
    if (this.sqliteDb) {
      this.sqliteDb
        .prepare('INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, JSON.stringify(val));
    } else {
      this.flushJson();
    }
  }

  private flushJson(): void {
    const tmp = `${this.jsonFallbackPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.cache, null, 2), 'utf8');
    fs.renameSync(tmp, this.jsonFallbackPath);
  }

  getSettings(): AppSettings {
    return {
      ...this.cache.settings,
      enabledAgents: { ...this.cache.settings.enabledAgents }
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const resolvedPatch: Partial<AppSettings> = { ...patch };
    if (resolvedPatch.showDshBadge !== undefined && resolvedPatch.enabledAgents === undefined) {
      resolvedPatch.enabledAgents = {
        ...this.cache.settings.enabledAgents,
        dsh: Boolean(resolvedPatch.showDshBadge)
      };
    }
    this.cache.settings = normalizeAppSettings(
      { ...this.cache.settings, ...resolvedPatch },
      this.cache.settings.enabledAgents
    );
    this.persistKv('settings', this.cache.settings);
    return this.getSettings();
  }

  getPrompts(): PromptTemplate[] {
    return [...this.cache.prompts];
  }

  savePrompts(prompts: PromptTemplate[]): PromptTemplate[] {
    this.cache.prompts = prompts;
    this.persistKv('prompts', prompts);
    return this.getPrompts();
  }

  getMcpStash(): Record<string, Record<string, McpServerConfig>> {
    return JSON.parse(JSON.stringify(this.cache.mcpStash));
  }

  setMcpStashEntry(agent: 'claude' | 'codex' | 'antigravity', name: string, config: McpServerConfig | null): void {
    if (!this.cache.mcpStash[agent]) this.cache.mcpStash[agent] = {};
    if (config) {
      this.cache.mcpStash[agent][name] = config;
    } else {
      delete this.cache.mcpStash[agent][name];
    }
    this.persistKv('mcpStash', this.cache.mcpStash);
  }

  ensureChannel(id: string, name: string, workspacePath: string | null): CollabChannel {
    const existing = this.cache.channels[id];
    if (existing) return existing;
    const ch: CollabChannel = {
      id,
      name,
      workspacePath,
      unreadCount: 0,
      lastMessageAtMs: Date.now()
    };
    this.cache.channels[id] = ch;
    if (this.sqliteDb) {
      this.sqliteDb
        .prepare(
          'INSERT OR IGNORE INTO collab_channels (id, name, workspace_path, unread_count, last_message_at_ms) VALUES (?, ?, ?, ?, ?)'
        )
        .run(ch.id, ch.name, ch.workspacePath, ch.unreadCount, ch.lastMessageAtMs);
    } else {
      this.flushJson();
    }
    return ch;
  }

  listChannels(): CollabChannel[] {
    return Object.values(this.cache.channels).sort((a, b) => {
      if (a.id === '#global') return -1;
      if (b.id === '#global') return 1;
      return b.lastMessageAtMs - a.lastMessageAtMs;
    });
  }

  listMessages(channelId: string, limit = 80): CollabMessage[] {
    return this.cache.messages.filter(m => m.channelId === channelId).slice(-limit);
  }

  /**
   * Highest autoTurnCount recorded for a collaboration chain, or null when the
   * chain has no stored messages. Used by the hub to derive turn counts on the
   * server side instead of trusting what an agent sends.
   */
  getChainMaxTurn(chainId: string): number | null {
    let max: number | null = null;
    for (const m of this.cache.messages) {
      if (m.chainId !== chainId) continue;
      const turn = Number(m.autoTurnCount) || 0;
      if (max === null || turn > max) max = turn;
    }
    return max;
  }

  appendMessage(msg: CollabMessage): CollabMessage {
    this.cache.messages.push(msg);
    this.trimChannelCache(msg.channelId);
    const ch = this.cache.channels[msg.channelId];
    if (ch) {
      ch.lastMessageAtMs = msg.createdAtMs;
      if (msg.sender !== 'user' && msg.sender !== 'system') {
        ch.unreadCount = (ch.unreadCount || 0) + 1;
      }
    }

    if (this.sqliteDb) {
      this.sqliteDb
        .prepare(
          `INSERT INTO collab_messages (
            id, channel_id, sender, target_agent, kind, content, redacted_count,
            request_reply, allow_write, auto_turn_count, status, created_at_ms, chain_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          msg.id,
          msg.channelId,
          msg.sender,
          msg.targetAgent ?? null,
          msg.kind,
          msg.content,
          msg.redactedCount,
          msg.requestReply ? 1 : 0,
          msg.allowWrite ? 1 : 0,
          msg.autoTurnCount,
          msg.status,
          msg.createdAtMs,
          msg.chainId
        );
      this.sqliteDb
        .prepare('UPDATE collab_channels SET last_message_at_ms = ?, unread_count = ? WHERE id = ?')
        .run(msg.createdAtMs, ch?.unreadCount || 0, msg.channelId);
    } else {
      this.flushJson();
    }
    return msg;
  }

  /** Drop the oldest cached messages of one channel beyond its cap. */
  private trimChannelCache(channelId: string): void {
    let count = 0;
    for (const m of this.cache.messages) if (m.channelId === channelId) count++;
    let excess = count - CACHED_MESSAGES_PER_CHANNEL;
    if (excess <= 0) return;
    this.cache.messages = this.cache.messages.filter(m => {
      if (excess > 0 && m.channelId === channelId) {
        excess--;
        return false;
      }
      return true;
    });
  }

  /** Returns true only when the unread counter actually changed. */
  markChannelRead(channelId: string): boolean {
    const ch = this.cache.channels[channelId];
    if (!ch || ch.unreadCount === 0) return false;
    ch.unreadCount = 0;
    if (this.sqliteDb) {
      this.sqliteDb.prepare('UPDATE collab_channels SET unread_count = 0 WHERE id = ?').run(channelId);
    } else {
      this.flushJson();
    }
    return true;
  }

  updateMessageStatus(id: string, status: CollabMessage['status']): void {
    const found = this.cache.messages.find(m => m.id === id);
    if (found) found.status = status;
    if (this.sqliteDb) {
      this.sqliteDb.prepare('UPDATE collab_messages SET status = ? WHERE id = ?').run(status, id);
    } else {
      this.flushJson();
    }
  }

  clearChannelMessages(channelId: string): void {
    this.cache.messages = this.cache.messages.filter(m => m.channelId !== channelId);
    if (this.sqliteDb) {
      this.sqliteDb.prepare('DELETE FROM collab_messages WHERE channel_id = ?').run(channelId);
    } else {
      this.flushJson();
    }
  }

  close(): void {
    try {
      this.sqliteDb?.close();
    } catch {
      // ignore
    }
  }
}
