import { useEffect, useState } from 'react';

/**
 * Current time that re-renders the caller every `intervalMs`. Quotas are only polled
 * every 15 minutes, so without this the reset countdowns and "updated x min ago"
 * labels would freeze between polls.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}
