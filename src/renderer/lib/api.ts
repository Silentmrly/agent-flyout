import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CallName, Calls, Events } from '../../shared/contract';
import type { ViewState } from '../../shared/domain';

type Args<K extends CallName> = Calls[K]['in'] extends void ? [] : [Calls[K]['in']];

export async function call<K extends CallName>(name: K, ...[input]: Args<K>): Promise<Calls[K]['out']> {
  const reply = await window.flyout.invoke(name, input);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as Calls[K]['out'];
}

export function on<K extends keyof Events>(event: K, cb: (payload: Events[K]) => void): () => void {
  return window.flyout.on(event, payload => cb(payload as Events[K]));
}

let state: ViewState | null = null;
const listeners = new Set<() => void>();
function setState(next: ViewState): void {
  state = next;
  listeners.forEach(l => l());
}
on('state', setState);
void call('state.get').then(setState);

export function useViewState(): ViewState | null {
  return useSyncExternalStore(
    cb => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state
  );
}

/** The clock, for everything that says "in" or "ago". */
export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** Loads something that is not part of the pushed state. Keeps the old value while reloading. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { value: T | null; error: string | null; reload(): void; set(v: T): void } {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    const id = ++latest.current;
    load().then(
      v => {
        if (id !== latest.current) return;
        setValue(v);
        setError(null);
      },
      e => id === latest.current && setError(e instanceof Error ? e.message : String(e))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, turn]);
  return { value, error, reload: () => setTurn(t => t + 1), set: setValue };
}
