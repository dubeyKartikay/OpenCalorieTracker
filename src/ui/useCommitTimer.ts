import { useCallback, useLayoutEffect, useRef } from 'react';

/** Time a local input handler through the commit of its matching results.
 * The key stays in memory. Only the static label and elapsed time are logged. */
export function useCommitTimer(label: 'search' | 'progress', resolvedKey: string | null) {
  const pending = useRef<{ key: string; start: number } | null>(null);
  useLayoutEffect(() => {
    if (process.env.EXPO_PUBLIC_PROFILE_INTERACTIONS !== '1') return;
    const mark = pending.current;
    if (mark && mark.key === resolvedKey) {
      pending.current = null;
      console.log(`[interaction] ${label}-to-commit ${(performance.now() - mark.start).toFixed(1)} ms`);
    }
  }, [label, resolvedKey]);
  return useCallback((key: string) => {
    if (process.env.EXPO_PUBLIC_PROFILE_INTERACTIONS === '1') {
      pending.current = key ? { key, start: performance.now() } : null;
    }
  }, []);
}
