export interface ModelRatePerMillion {
  inputUsd: number;
  cachedInputUsd: number;
  outputUsd: number;
}

const DEFAULT_RATES: Record<string, ModelRatePerMillion> = {
  // Claude models
  'claude-opus-4': { inputUsd: 15, cachedInputUsd: 1.5, outputUsd: 75 },
  'claude-sonnet-4': { inputUsd: 3, cachedInputUsd: 0.3, outputUsd: 15 },
  'claude-haiku-4': { inputUsd: 0.8, cachedInputUsd: 0.08, outputUsd: 4 },
  'claude-3-5-sonnet': { inputUsd: 3, cachedInputUsd: 0.3, outputUsd: 15 },
  // OpenAI / Codex models
  'gpt-5': { inputUsd: 2.5, cachedInputUsd: 0.25, outputUsd: 10 },
  'gpt-6': { inputUsd: 2.5, cachedInputUsd: 0.25, outputUsd: 10 },
  'o3': { inputUsd: 2, cachedInputUsd: 0.5, outputUsd: 8 },
  'o4-mini': { inputUsd: 1.1, cachedInputUsd: 0.275, outputUsd: 4.4 },
  'codex': { inputUsd: 2, cachedInputUsd: 0.2, outputUsd: 8 },
  // Gemini / Antigravity models
  'gemini-2.5-pro': { inputUsd: 1.25, cachedInputUsd: 0.3125, outputUsd: 10 },
  'gemini-2.5-flash': { inputUsd: 0.15, cachedInputUsd: 0.0375, outputUsd: 0.6 },
  'gemini-4': { inputUsd: 1.25, cachedInputUsd: 0.125, outputUsd: 10 },
  // DeepSeek
  'deepseek': { inputUsd: 0.27, cachedInputUsd: 0.07, outputUsd: 1.1 }
};

export function resolveModelRate(modelName?: string | null, fallbackAgent?: string): ModelRatePerMillion {
  const m = String(modelName || '').toLowerCase();
  if (m.includes('opus')) return DEFAULT_RATES['claude-opus-4'];
  if (m.includes('haiku')) return DEFAULT_RATES['claude-haiku-4'];
  if (m.includes('sonnet') || m.includes('claude')) return DEFAULT_RATES['claude-sonnet-4'];
  if (m.includes('o4-mini')) return DEFAULT_RATES['o4-mini'];
  if (m.includes('o3')) return DEFAULT_RATES['o3'];
  if (m.includes('gpt-') || m.includes('codex')) return DEFAULT_RATES['gpt-5'];
  if (m.includes('flash')) return DEFAULT_RATES['gemini-2.5-flash'];
  if (m.includes('gemini') || m.includes('carbon') || m.includes('argon')) return DEFAULT_RATES['gemini-4'];
  if (m.includes('deepseek')) return DEFAULT_RATES['deepseek'];

  switch (fallbackAgent) {
    case 'claude':
      return DEFAULT_RATES['claude-sonnet-4'];
    case 'codex':
      return DEFAULT_RATES['codex'];
    case 'antigravity':
      return DEFAULT_RATES['gemini-4'];
    case 'dsh':
      return DEFAULT_RATES['deepseek'];
    default:
      return DEFAULT_RATES['gpt-5'];
  }
}

/**
 * Compute USD cost where cached input tokens are billed at the discounted cache-read rate (typically 0.1x).
 */
export function estimateTokenCostUsd(
  usage: {
    inputTokens: number;
    cachedInputTokens?: number;
    cacheCreationTokens?: number;
    outputTokens: number;
  },
  modelName?: string | null,
  fallbackAgent?: string
): number {
  const rate = resolveModelRate(modelName, fallbackAgent);
  const input = Math.max(0, usage.inputTokens || 0);
  const cached = Math.max(0, usage.cachedInputTokens || 0);
  const cacheCreate = Math.max(0, usage.cacheCreationTokens || 0);
  const output = Math.max(0, usage.outputTokens || 0);

  const cost =
    (input * rate.inputUsd +
      cached * rate.cachedInputUsd +
      cacheCreate * (rate.inputUsd * 1.25) +
      output * rate.outputUsd) /
    1_000_000;

  return Math.round(cost * 10000) / 10000;
}

export function formatLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getLastNDaysKeys(days: number, nowMs = Date.now()): string[] {
  const keys: string[] = [];
  const base = new Date(nowMs);
  base.setHours(12, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date(base.getTime() - i * 86400_000);
    keys.push(formatLocalDateKey(dt.getTime()));
  }
  return keys;
}

export function computeBottleneckPercent(windows: Array<{ remainingPercent: number; source?: string }>): number | null {
  const valid = windows.filter(w => w && w.source !== 'unavailable' && Number.isFinite(w.remainingPercent));
  if (valid.length === 0) return null;
  let min = valid[0].remainingPercent;
  for (const w of valid) {
    if (w.remainingPercent < min) min = w.remainingPercent;
  }
  return Math.max(0, Math.min(100, Math.round(min * 10) / 10));
}
