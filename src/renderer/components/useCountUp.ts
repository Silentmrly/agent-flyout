import { useEffect, useRef, useState } from 'react';

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Tweens a number toward `target` with an ease-out curve (rAF driven).
 * The first non-null value counts up from 0; later changes tween from the current value.
 * Returns null while target is null.
 */
export function useCountUp(target: number | null, durationMs = 650): number | null {
  const [value, setValue] = useState<number | null>(target === null ? null : prefersReducedMotion() ? target : 0);
  const fromRef = useRef<number>(0);
  const currentRef = useRef<number | null>(value);
  currentRef.current = value;

  useEffect(() => {
    if (target === null) {
      setValue(null);
      return;
    }
    if (prefersReducedMotion()) {
      setValue(target);
      return;
    }
    const from = currentRef.current ?? 0;
    if (Math.abs(from - target) < 0.05) {
      setValue(target);
      return;
    }
    fromRef.current = from;
    const start = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      setValue(fromRef.current + (target - fromRef.current) * eased);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs]);

  return value;
}
