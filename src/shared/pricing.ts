/**
 * Rough API-equivalent cost of local token usage, in USD per million tokens.
 * These are list prices for orientation, not a bill: subscriptions are not charged per token.
 * Users can override or extend the table with ~/.agent-flyout/pricing.json.
 */
export interface ModelRate {
  input: number;
  cached: number;
  output: number;
}

/** First match wins, so put the specific before the general. */
const RATES: Array<[pattern: RegExp, rate: ModelRate]> = [
  [/fable-5-2/, { input: 8, cached: 0.2, output: 40 }],
  [/fable/, { input: 10, cached: 0.25, output: 50 }],
  [/opus-5-[5-9]/, { input: 4, cached: 0.2, output: 20 }],
  [/opus-(4-[5-9]|5)/, { input: 5, cached: 0.5, output: 25 }],
  [/opus/, { input: 15, cached: 1.5, output: 75 }],
  [/sonnet-5-[5-9]/, { input: 2, cached: 0.1, output: 10 }],
  [/haiku-5/, { input: 0.1, cached: 0.01, output: 0.5 }],
  [/haiku-4/, { input: 1, cached: 0.1, output: 5 }],
  [/haiku/, { input: 0.8, cached: 0.08, output: 4 }],
  [/sonnet|claude/, { input: 3, cached: 0.3, output: 15 }],

  [/gpt-6.*astra/, { input: 10, cached: 1, output: 50 }],
  [/gpt-6.*luna/, { input: 0.1, cached: 0.01, output: 0.5 }],
  [/gpt-6/, { input: 2, cached: 0.2, output: 10 }],
  [/gpt-5\.6.*terra/, { input: 2, cached: 0.2, output: 12 }],
  [/gpt-5\.6.*luna/, { input: 0.2, cached: 0.02, output: 1.2 }],
  [/gpt-5\.[56]/, { input: 5, cached: 0.5, output: 30 }],
  [/gpt-5\.4.*mini/, { input: 0.75, cached: 0.075, output: 4.5 }],
  [/gpt-5\.4/, { input: 2.5, cached: 0.25, output: 15 }],
  [/gpt-5\.[123]/, { input: 1.75, cached: 0.175, output: 14 }],
  [/gpt-5.*mini/, { input: 0.25, cached: 0.025, output: 2 }],
  [/gpt-|codex/, { input: 1.25, cached: 0.125, output: 10 }],
  [/o4-mini/, { input: 1.1, cached: 0.275, output: 4.4 }],
  [/\bo3/, { input: 2, cached: 0.5, output: 8 }],

  [/gemini.*flash/, { input: 0.3, cached: 0.03, output: 2.5 }],
  [/gemini|carbon|argon/, { input: 2, cached: 0.2, output: 12 }],
  [/deepseek/, { input: 0.28, cached: 0.028, output: 0.42 }]
];

const FALLBACK: Record<string, string> = {
  claude: 'claude-sonnet',
  codex: 'codex',
  antigravity: 'gemini',
  dsh: 'deepseek'
};

let overrides: Array<[string, ModelRate]> = [];

/** `{ "model-substring": { input, cached, output } }`; invalid rows are ignored. */
export function setPricingOverrides(raw: unknown): number {
  overrides = [];
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, Partial<ModelRate>>)) {
      const rate = { input: Number(v?.input), cached: Number(v?.cached ?? Number(v?.input) / 10), output: Number(v?.output) };
      if (k && Object.values(rate).every(n => Number.isFinite(n) && n >= 0)) overrides.push([k.toLowerCase(), rate]);
    }
  }
  return overrides.length;
}

export function resolveRate(model: string | null | undefined, agent?: string): ModelRate {
  const name = String(model || '').toLowerCase();
  const custom = overrides.find(([k]) => name.includes(k));
  if (custom) return custom[1];
  const hit = RATES.find(([re]) => name && re.test(name));
  if (hit) return hit[1];
  const fallback = FALLBACK[agent ?? ''] ?? 'codex';
  return RATES.find(([re]) => re.test(fallback))![1];
}

export interface UsageAmounts {
  /** Uncached input. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export function costUsd(u: UsageAmounts, model: string | null | undefined, agent?: string): number {
  const r = resolveRate(model, agent);
  return (u.input * r.input + u.cacheRead * r.cached + u.cacheWrite * r.input * 1.25 + u.output * r.output) / 1e6;
}
