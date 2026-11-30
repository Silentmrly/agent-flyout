import { ALL_AGENT_IDS, type AgentId, type AppSettings, type QuotaWindow } from './types';

export function getVisibleAgentIds(
  settings: Pick<AppSettings, 'enabledAgents' | 'showDshBadge'>
): AgentId[] {
  const map = settings.enabledAgents;
  const list = map
    ? ALL_AGENT_IDS.filter(id => Boolean(map[id]))
    : ALL_AGENT_IDS.filter(id => (id === 'dsh' ? settings.showDshBadge : true));
  return list.length > 0 ? list : ['claude'];
}

export type ResolvedQuotaRings =
  | {
      mode: 'dual';
      outer: QuotaWindow; // 5h / short window
      inner: QuotaWindow; // weekly / 7d window
    }
  | {
      mode: 'single';
      single: QuotaWindow;
      kind: '5h' | 'weekly' | 'other';
    }
  | {
      mode: 'none';
    };

function isFiveHourWindow(w: QuotaWindow): boolean {
  if (w.windowMinutes !== null && w.windowMinutes > 0) {
    return w.windowMinutes <= 720;
  }
  return /(?:^|[^0-9])5\s*h\b|5_hour|five_hour|5小时/i.test(`${w.id} ${w.label}`);
}

function isWeeklyWindow(w: QuotaWindow): boolean {
  if (w.windowMinutes !== null && w.windowMinutes > 0) {
    return w.windowMinutes >= 4320;
  }
  return /7天|7\s*d\b|7_day|week|周额度|按周/i.test(`${w.id} ${w.label}`);
}

function pickBottleneck(list: QuotaWindow[]): QuotaWindow | null {
  if (list.length === 0) return null;
  return list.reduce((best, cur) => {
    if (cur.remainingPercent !== best.remainingPercent) {
      return cur.remainingPercent < best.remainingPercent ? cur : best;
    }
    const bestReset = best.resetsAtMs ?? Number.MAX_SAFE_INTEGER;
    const curReset = cur.resetsAtMs ?? Number.MAX_SAFE_INTEGER;
    return curReset < bestReset ? cur : best;
  });
}

/**
 * Classifies quota windows into outer 5h and inner weekly rings.
 * Falls back cleanly to a single ring when only one window category exists.
 */
export function resolveQuotaRings(windows: QuotaWindow[]): ResolvedQuotaRings {
  const valid = windows.filter(w => Number.isFinite(w.remainingPercent));
  if (valid.length === 0) {
    return { mode: 'none' };
  }

  const fiveHour = pickBottleneck(valid.filter(isFiveHourWindow));
  const weekly = pickBottleneck(valid.filter(w => !isFiveHourWindow(w) && isWeeklyWindow(w)));

  if (fiveHour && weekly) {
    return { mode: 'dual', outer: fiveHour, inner: weekly };
  }
  if (fiveHour) {
    return { mode: 'single', single: fiveHour, kind: '5h' };
  }
  if (weekly) {
    return { mode: 'single', single: weekly, kind: 'weekly' };
  }

  return { mode: 'single', single: pickBottleneck(valid)!, kind: 'other' };
}
