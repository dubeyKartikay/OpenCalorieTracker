import { describe, expect, it, vi } from 'vitest';
import {
  isCalorieSearchQuery,
  isStaleQueryResults,
  parsePinIdList,
  reconcileExpandedFoodKey,
  resolveRowInitialPortion,
  runSessionGuardedAdd,
} from '../foodSearchState';
import { computeScrollTargetAboveKeyboard } from '../keyboardScrollMath';

describe('foodSearchState helpers', () => {
  it('parsePinIdList handles empty, valid, and malformed pin payloads without throwing', () => {
    expect(parsePinIdList(null)).toEqual({ pinIds: new Set(), valid: true });
    expect(parsePinIdList(undefined)).toEqual({ pinIds: new Set(), valid: true });

    const valid = parsePinIdList('["user:oats","pack:egg"]');
    expect(valid.valid).toBe(true);
    expect([...valid.pinIds]).toEqual(['user:oats', 'pack:egg']);

    const corrupt = parsePinIdList('{not-json');
    expect(corrupt.valid).toBe(false);
    expect(corrupt.pinIds.size).toBe(0);

    const wrongShape = parsePinIdList('{"id":"oats"}');
    expect(wrongShape.valid).toBe(false);

    const wrongItems = parsePinIdList('[1, 2]');
    expect(wrongItems.valid).toBe(false);
  });

  it('isStaleQueryResults distinguishes previous-query debounce from same-query revision refreshes', () => {
    // Empty query is never stale.
    expect(isStaleQueryResults('', 'burg', false)).toBe(false);
    // Debouncing a new query marks the prior results stale.
    expect(isStaleQueryResults('burger', 'burg', true)).toBe(true);
    // Different resolved key is stale even if debouncing just ended.
    expect(isStaleQueryResults('burger', 'burg', false)).toBe(true);
    // Same-query refresh (e.g. saving a personal unit bumps revision) is NOT stale.
    expect(isStaleQueryResults('burger', 'burger', false)).toBe(false);
  });

  it('isCalorieSearchQuery matches calorie queries independently of photo state', () => {
    expect(isCalorieSearchQuery('', 'kcal')).toBe(false);
    expect(isCalorieSearchQuery('burger', 'kcal')).toBe(false);
    expect(isCalorieSearchQuery('450', 'kcal')).toBe(true);
    expect(isCalorieSearchQuery('300-400 kcal', 'kcal')).toBe(true);
    expect(isCalorieSearchQuery('1800 kJ', 'kcal')).toBe(true);
  });

  it('reconcileExpandedFoodKey clears expanded state for stale queries or dropped rows, but keeps same-query refreshes open', () => {
    const visible = new Set(['pack:veg-burger', 'pack:pizza-burger']);

    // Same-query settled or refreshing (staleQuery = false) keeps the expanded row mounted.
    expect(reconcileExpandedFoodKey('pack:pizza-burger', visible, false)).toBe('pack:pizza-burger');
    // Stale previous-query rows must not stay expanded while a new query is pending.
    expect(reconcileExpandedFoodKey('pack:pizza-burger', visible, true)).toBeNull();
    // When refreshed results omit the previously expanded row, clear the key so Back isn't swallowed.
    expect(reconcileExpandedFoodKey('pack:chicken-burger', visible, false)).toBeNull();
    expect(reconcileExpandedFoodKey(null, visible, false)).toBeNull();
  });

  it('resolveRowInitialPortion seeds calorie matches from the matched default serving while preserving explicit overrides', () => {
    const halfServing = { amount: 0.5, unit: 'serving' };
    const learnedPortion = { amount: 2, unit: 'serving' };
    const defaultServing = { amount: 1, unit: 'serving' };
    const userPicked = { amount: 1.5, unit: 'serving' };

    // Normal search prefers logged snapshot -> learned portion -> default serving.
    expect(resolveRowInitialPortion({
      chosen: null,
      loggedQuantity: halfServing,
      learnedPortion,
      usualPortion: defaultServing,
      preferDefaultPortion: false,
    })).toEqual(halfServing);

    expect(resolveRowInitialPortion({
      chosen: null,
      loggedQuantity: null,
      learnedPortion,
      usualPortion: defaultServing,
      preferDefaultPortion: false,
    })).toEqual(learnedPortion);

    // Calorie search ignores logged/learned portions so a 450 kcal match displays 450 kcal.
    expect(resolveRowInitialPortion({
      chosen: null,
      loggedQuantity: halfServing,
      learnedPortion,
      usualPortion: defaultServing,
      preferDefaultPortion: true,
    })).toEqual(defaultServing);

    // Explicit user choice while expanded always wins.
    expect(resolveRowInitialPortion({
      chosen: userPicked,
      loggedQuantity: halfServing,
      learnedPortion,
      usualPortion: defaultServing,
      preferDefaultPortion: true,
    })).toEqual(userPicked);
  });

  it('runSessionGuardedAdd blocks concurrent second writes and still completes for the active session', async () => {
    let busy = false;
    const runExclusive = async (task: () => Promise<void>) => {
      if (busy) return;
      busy = true;
      try {
        await task();
      } catch {
        // Mirrors useAction() catching and storing errors without rethrowing.
      } finally {
        busy = false;
      }
    };

    let resolveFirst!: () => void;
    const firstCommit = vi.fn(() => new Promise<void>(resolve => { resolveFirst = resolve; }));
    const secondCommit = vi.fn(async () => {});
    const onFirstCommitted = vi.fn();
    const onSecondCommitted = vi.fn();
    const session = 3;

    const firstPromise = runSessionGuardedAdd({
      session,
      getCurrentSession: () => session,
      runExclusive,
      commit: firstCommit,
      onCommitted: onFirstCommitted,
    });

    const secondResult = await runSessionGuardedAdd({
      session,
      getCurrentSession: () => session,
      runExclusive,
      commit: secondCommit,
      onCommitted: onSecondCommitted,
    });

    expect(secondResult).toEqual({ committed: false, error: null });
    expect(secondCommit).not.toHaveBeenCalled();
    expect(onSecondCommitted).not.toHaveBeenCalled();

    resolveFirst();
    const firstResult = await firstPromise;
    expect(firstResult).toEqual({ committed: true, error: null });
    expect(firstCommit).toHaveBeenCalledTimes(1);
    expect(onFirstCommitted).toHaveBeenCalledTimes(1);
  });

  it('runSessionGuardedAdd ignores late completions after session changes and surfaces write errors inline', async () => {
    let currentSession = 5;
    let resolveCommit!: () => void;
    const onCommitted = vi.fn();

    const pending = runSessionGuardedAdd({
      session: 5,
      getCurrentSession: () => currentSession,
      runExclusive: async task => { await task(); },
      commit: () => new Promise<void>(resolve => { resolveCommit = resolve; }),
      onCommitted,
    });

    // Composer closed/reopened while write was in flight.
    currentSession = 6;
    resolveCommit();
    expect(await pending).toEqual({ committed: false, error: null });
    expect(onCommitted).not.toHaveBeenCalled();

    // Failed write returns error message for inline display and does not trigger onCommitted.
    const failedResult = await runSessionGuardedAdd({
      session: 6,
      getCurrentSession: () => currentSession,
      runExclusive: async task => {
        try { await task(); } catch { /* handled by useAction */ }
      },
      commit: async () => { throw new Error('disk full'); },
      onCommitted,
    });
    expect(failedResult).toEqual({ committed: false, error: 'disk full' });
    expect(onCommitted).not.toHaveBeenCalled();
  });

  it('computeScrollTargetAboveKeyboard reveals an expanded row near the bottom even when keyboard is closed', () => {
    const nextY = computeScrollTargetAboveKeyboard({
      currentScrollY: 120,
      scrollViewTop: 110,
      scrollViewHeight: 600,
      nodeTop: 580,
      nodeHeight: 280,
      windowHeight: 840,
      keyboardHeight: 0,
    });
    // Row bottom (860) exceeds visibleBottom (110 + 600 - 18 = 692) by 168px.
    expect(nextY).toBe(288);
  });
});
