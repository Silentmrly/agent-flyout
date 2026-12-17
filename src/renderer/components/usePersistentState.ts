import { useEffect, useState } from 'react';

const PREFIX = 'agent-flyout:';

function read<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(PREFIX + key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

/**
 * useState that survives the flyout being collapsed to the capsule (which unmounts the
 * panel) and app restarts. Used for UI-only state such as the last tab and unsent drafts.
 * Switching `key` loads the value stored under the new key.
 */
export function usePersistentState<T>(key: string, fallback: T): [T, (value: T) => void] {
  const [state, setState] = useState<{ key: string; value: T }>(() => ({ key, value: read(key, fallback) }));
  const value = state.key === key ? state.value : read(key, fallback);

  useEffect(() => {
    if (state.key !== key) setState({ key, value: read(key, fallback) });
  }, [key]);

  const set = (next: T) => {
    setState({ key, value: next });
    try {
      if (next === undefined || next === null || next === '') window.localStorage.removeItem(PREFIX + key);
      else window.localStorage.setItem(PREFIX + key, JSON.stringify(next));
    } catch {
      // storage full or unavailable: keep the in-memory value
    }
  };
  return [value, set];
}
