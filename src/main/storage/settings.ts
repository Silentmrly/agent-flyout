import { AGENT_IDS, type AgentId } from '../../shared/agents';
import type { AppSettings, PromptTemplate, SettingsView } from '../../shared/domain';
import { ChangeEmitter } from '../emitter';
import type { Database } from './database';

export const DEFAULT_SETTINGS: AppSettings = {
  scale: 1,
  theme: 'system',
  enabledAgents: { claude: true, codex: true, antigravity: true, dsh: false },
  edgeDockEnabled: true,
  soundOnApproval: true,
  fullscreenAutoHide: true,
  autoStart: false,
  clickThrough: false,
  pinned: false,
  edgeDocked: 'none',
  capsulePosition: null,
  deckBounds: null,
  claude5hBudgetTokens: 25_000_000,
  claude7dBudgetTokens: 150_000_000,
  dshCeilingCny: 50,
  activeWorkspace: null,
  failover: true
};

export const DEFAULT_PROMPTS: PromptTemplate[] = [
  {
    id: 'review-diff',
    title: '审查改动',
    body: '请审查当前变更的正确性、边界条件、并发风险和性能隐患，直接指出最关键的问题并给出最小改动建议。'
  },
  {
    id: 'triage-error',
    title: '定位报错',
    body: '请结合报错日志和上下文分析直接根因、复现路径，并给出验证步骤与修复方案。\n\n报错：\n'
  },
  {
    id: 'consult-arch',
    title: '反方压力测试',
    body: '请对下面的技术方案做反方压力测试：有哪些隐藏假设、失败模式和更简洁的替代方案？\n\n方案：\n'
  }
];

const KEYS = Object.keys(DEFAULT_SETTINGS) as Array<keyof AppSettings>;
const clamp = (n: unknown, lo: number, hi: number, fallback: number) =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;

/** Accepts anything ever stored (including v0.1's `showDshBadge`) and returns valid settings. */
export function normalizeSettings(raw: Record<string, unknown>, previous?: AppSettings): AppSettings {
  const base = previous ?? DEFAULT_SETTINGS;
  const out = { ...base } as Record<string, unknown>;
  for (const key of KEYS) {
    const want = DEFAULT_SETTINGS[key];
    const got = raw[key];
    if (got === undefined) continue;
    // Booleans and strings must keep their type; null is only valid where the default is null.
    if (want === null || typeof got === typeof want) out[key] = got;
  }
  const s = out as unknown as AppSettings;

  const agents = raw.enabledAgents as Partial<Record<AgentId, boolean>> | undefined;
  const next = { ...base.enabledAgents };
  if (agents && typeof agents === 'object') {
    for (const id of AGENT_IDS) next[id] = Boolean(agents[id] ?? next[id]);
  } else if (typeof raw.showDshBadge === 'boolean') {
    next.dsh = raw.showDshBadge;
  }
  // At least one agent must stay visible, or the strip has nothing to grab.
  s.enabledAgents = AGENT_IDS.some(id => next[id])
    ? next
    : AGENT_IDS.some(id => base.enabledAgents[id])
      ? { ...base.enabledAgents }
      : { ...DEFAULT_SETTINGS.enabledAgents };

  if (!['system', 'dark', 'light'].includes(s.theme)) s.theme = 'system';
  if (!['none', 'left', 'right', 'top'].includes(s.edgeDocked)) s.edgeDocked = 'none';
  s.scale = clamp(s.scale, 0.7, 1.8, 1);
  s.claude5hBudgetTokens = clamp(s.claude5hBudgetTokens, 1000, 1e12, DEFAULT_SETTINGS.claude5hBudgetTokens);
  s.claude7dBudgetTokens = clamp(s.claude7dBudgetTokens, 1000, 1e12, DEFAULT_SETTINGS.claude7dBudgetTokens);
  s.dshCeilingCny = clamp(s.dshCeilingCny, 1, 1e9, DEFAULT_SETTINGS.dshCeilingCny);
  return s;
}

/** OS-level encryption (DPAPI via Electron safeStorage). Tests and unsupported systems pass none. */
export interface SecretBox {
  encrypt(plain: string): string;
  decrypt(sealed: string): string;
}

export class SettingsStore extends ChangeEmitter {
  private current: AppSettings;
  private token: string | null = null;

  constructor(
    private readonly db: Database,
    private readonly box: SecretBox | null = null
  ) {
    super();
    const stored = db.getKv<Record<string, unknown>>('settings') ?? {};
    this.current = normalizeSettings(stored);
    this.token = this.loadToken(stored);
  }

  private loadToken(stored: Record<string, unknown>): string | null {
    const sealed = this.db.getKv<{ sealed?: string; plain?: string }>('claudeToken');
    if (sealed?.sealed && this.box) {
      try {
        return this.box.decrypt(sealed.sealed);
      } catch {
        return null; // sealed for another user or machine
      }
    }
    if (sealed?.plain) return sealed.plain;
    // v0.1 kept the token in clear text inside the settings row. Move it out.
    const legacy = stored.claudeOAuthToken;
    if (typeof legacy === 'string' && legacy.trim()) {
      this.setClaudeToken(legacy);
      this.db.setKv('settings', this.current);
      return legacy.trim();
    }
    return null;
  }

  get(): AppSettings {
    return { ...this.current, enabledAgents: { ...this.current.enabledAgents } };
  }

  view(): SettingsView {
    return { ...this.get(), claudeTokenSet: this.token !== null };
  }

  update(patch: Partial<AppSettings>): AppSettings {
    this.current = normalizeSettings(patch as Record<string, unknown>, this.current);
    this.db.setKv('settings', this.current);
    this.changed();
    return this.get();
  }

  getClaudeToken(): string | null {
    return this.token;
  }

  setClaudeToken(raw: string | null): void {
    this.token = raw?.trim() || null;
    this.db.setKv(
      'claudeToken',
      this.token === null ? {} : this.box ? { sealed: this.box.encrypt(this.token) } : { plain: this.token }
    );
    this.changed();
  }

  getPrompts(): PromptTemplate[] {
    const stored = this.db.getKv<PromptTemplate[]>('prompts');
    return Array.isArray(stored) ? stored.map(({ id, title, body }) => ({ id, title, body })) : DEFAULT_PROMPTS;
  }

  savePrompts(prompts: PromptTemplate[]): PromptTemplate[] {
    this.db.setKv('prompts', prompts);
    return this.getPrompts();
  }
}
