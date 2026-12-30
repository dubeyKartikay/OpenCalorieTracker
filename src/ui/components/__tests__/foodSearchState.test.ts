import { describe, expect, it, vi } from 'vitest';
import {
  advanceBucketDisclosure,
  clearPendingShowMore,
  commitShowMore,
  computeBucketDisclosureSlice,
  createInitialDisclosureState,
  createPaginatedSearchState,
  createSingleFlightCoalescer,
  DEFAULT_DATABASE_INITIAL_CAP,
  DEFAULT_DATABASE_STEP,
  DEFAULT_SEARCH_FETCH_STEP,
  DEFAULT_YOURS_INITIAL_CAP,
  DEFAULT_YOURS_STEP,
  failShowMore,
  isCalorieSearchQuery,
  isStaleQueryResults,
  makeSearchScopeKey,
  parsePinIdList,
  patchHoistedPortionDraft,
  planShowMoreTransition,
  readHoistedPortionDraft,
  reconcileCompositeMealPreview,
  reconcileExpandedFoodKey,
  reconcilePortionChoiceScope,
  resolveDisclosureState,
  resolveRequestedPortionForFood,
  resolveRowInitialPortion,
  runSessionGuardedAdd,
  syncPaginatedSearchScope,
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

    // Explicit query serving (e.g. "30 g Cadbury Dairy Milk") overrides logged, learned, and default servings.
    const requested30g = { amount: 30, unit: 'g' };
    expect(resolveRowInitialPortion({
      chosen: null,
      requestedPortion: requested30g,
      loggedQuantity: halfServing,
      learnedPortion,
      usualPortion: defaultServing,
      preferDefaultPortion: false,
    })).toEqual(requested30g);

    // Explicit user choice while expanded always wins over both calorie default and requested query serving.
    expect(resolveRowInitialPortion({
      chosen: userPicked,
      requestedPortion: requested30g,
      loggedQuantity: halfServing,
      learnedPortion,
      usualPortion: defaultServing,
      preferDefaultPortion: true,
    })).toEqual(userPicked);

    // Unsupported requested serving resolves to null and falls back without inventing a package size.
    expect(resolveRequestedPortionForFood(
      {
        id: 'cdm',
        name: 'Cadbury Dairy Milk',
        brand: 'Cadbury',
        category: null,
        prep_state: 'unknown',
        basis: 'per_100g',
        serving_g: 45,
        serving_ml: null,
        nutrients: {
          kcal: 534,
          protein_g: 7.3,
          carbs_g: 59,
          fat_g: 30,
          fiber_g: null,
          sugar_g: null,
          sat_fat_g: null,
          sodium_mg: null,
          calcium_mg: null,
          iron_mg: null,
          potassium_mg: null,
        },
        units: [],
        provenance_kind: 'database',
        source_pack_id: 'pack',
        source_id: 'cdm',
        source_version: '1',
      },
      { amount: 1, unit: 'pack' },
      ['g', 'oz', 'serving'],
    )).toBeNull();
  });

  it('reconcilePortionChoiceScope clears stale manual edits when search quantity changes and returns (M4)', () => {
    const scope30 = 'Breakfast:2026-12-21:usual:30:g';
    const scope60 = 'Breakfast:2026-12-21:usual:60:g';
    let chosen: { scope: string; quantity: { amount: number; unit: string } } | null = {
      scope: scope30,
      quantity: { amount: 45, unit: 'g' },
    };

    // Same-scope refresh / Show More preserves manual edit.
    chosen = reconcilePortionChoiceScope(chosen, scope30, scope30);
    expect(chosen).toEqual({ scope: scope30, quantity: { amount: 45, unit: 'g' } });

    // Switching from 30 g -> 60 g clears the manual edit.
    chosen = reconcilePortionChoiceScope(chosen, scope30, scope60);
    expect(chosen).toBeNull();

    // Returning from 60 g -> 30 g does NOT resurrect the old 45 g manual choice.
    chosen = reconcilePortionChoiceScope(chosen, scope60, scope30);
    expect(chosen).toBeNull();
    expect(resolveRowInitialPortion({
      chosen: chosen?.quantity ?? null,
      requestedPortion: { amount: 30, unit: 'g' },
      loggedQuantity: { amount: 100, unit: 'g' },
      learnedPortion: { amount: 45, unit: 'g' },
      usualPortion: { amount: 45, unit: 'g' },
      preferDefaultPortion: false,
    })).toEqual({ amount: 30, unit: 'g' });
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

  it('initializes per-bucket disclosure caps and resets automatically when the query changes', () => {
    const initial = createInitialDisclosureState('rice');
    expect(initial).toEqual({
      query: 'rice',
      yoursLimit: DEFAULT_YOURS_INITIAL_CAP,
      databaseLimit: DEFAULT_DATABASE_INITIAL_CAP,
      fetchLimit: DEFAULT_SEARCH_FETCH_STEP,
    });

    const expanded = advanceBucketDisclosure(initial, 'rice', 'database');
    expect(expanded.databaseLimit).toBe(DEFAULT_DATABASE_INITIAL_CAP + DEFAULT_DATABASE_STEP);
    expect(expanded.yoursLimit).toBe(DEFAULT_YOURS_INITIAL_CAP);
    expect(expanded.fetchLimit).toBe(DEFAULT_SEARCH_FETCH_STEP);

    expect(resolveDisclosureState(expanded, 'rice')).toBe(expanded);
    expect(resolveDisclosureState(expanded, 'oats')).toEqual({
      query: 'oats',
      yoursLimit: DEFAULT_YOURS_INITIAL_CAP,
      databaseLimit: DEFAULT_DATABASE_INITIAL_CAP,
      fetchLimit: DEFAULT_SEARCH_FETCH_STEP,
    });
  });

  it('computes exact remaining counts and Show more pill labels when all matches are loaded', () => {
    const items = Array.from({ length: 12 }, (_, i) => `item-${i + 1}`);

    const first = computeBucketDisclosureSlice(items, 5, false, 10);
    expect(first.visible).toHaveLength(5);
    expect(first.hasMore).toBe(true);
    expect(first.nextRevealCount).toBe(7);
    expect(first.needsMoreFromSource).toBe(false);
    expect(first.buttonLabel).toBe('Show 7 more');
    expect(first.sectionCountLabel).toBe('5 of 12');

    const second = computeBucketDisclosureSlice(items, 15, false, 10);
    expect(second.visible).toHaveLength(12);
    expect(second.hasMore).toBe(false);
    expect(second.buttonLabel).toBeNull();
    expect(second.sectionCountLabel).toBe('12');
  });

  it('steps through loaded database results without re-fetching, then bumps fetchLimit at the pool edge', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `db-${i + 1}`);
    let state = createInitialDisclosureState('chicken');

    const slice1 = computeBucketDisclosureSlice(fifty, state.databaseLimit, true, DEFAULT_DATABASE_STEP);
    expect(slice1.visible).toHaveLength(10);
    expect(slice1.sectionCountLabel).toBe('10 of 50+');
    expect(slice1.buttonLabel).toBe('Show 15 more');
    expect(slice1.needsMoreFromSource).toBe(false);

    state = advanceBucketDisclosure(state, 'chicken', 'database', { needsMoreFromSource: slice1.needsMoreFromSource });
    expect(state.databaseLimit).toBe(25);
    expect(state.fetchLimit).toBe(50);

    const slice2 = computeBucketDisclosureSlice(fifty, state.databaseLimit, true, DEFAULT_DATABASE_STEP);
    expect(slice2.visible).toHaveLength(25);
    expect(slice2.sectionCountLabel).toBe('25 of 50+');
    expect(slice2.needsMoreFromSource).toBe(false);

    state = advanceBucketDisclosure(state, 'chicken', 'database', { needsMoreFromSource: slice2.needsMoreFromSource });
    expect(state.databaseLimit).toBe(40);
    expect(state.fetchLimit).toBe(50);

    const slice3 = computeBucketDisclosureSlice(fifty, state.databaseLimit, true, DEFAULT_DATABASE_STEP);
    expect(slice3.visible).toHaveLength(40);
    expect(slice3.needsMoreFromSource).toBe(true);
    expect(slice3.buttonLabel).toBe('Show 15 more');

    state = advanceBucketDisclosure(state, 'chicken', 'database', { needsMoreFromSource: slice3.needsMoreFromSource });
    expect(state.databaseLimit).toBe(55);
    expect(state.fetchLimit).toBe(100);
  });

  it('forces a catalog fetch bump when a filtered bucket has fewer loaded items than the step size', () => {
    const filteredYours = ['meal-1', 'meal-2', 'meal-3'];
    const slice = computeBucketDisclosureSlice(filteredYours, 5, true, DEFAULT_YOURS_STEP);
    expect(slice.visible).toHaveLength(3);
    expect(slice.hasMore).toBe(true);
    expect(slice.needsMoreFromSource).toBe(true);
    expect(slice.buttonLabel).toBe('Show 10 more');
    expect(slice.sectionCountLabel).toBe('3 of 3+');

    const initial = createInitialDisclosureState('dal');
    const next = advanceBucketDisclosure(initial, 'dal', 'yours', { needsMoreFromSource: slice.needsMoreFromSource });
    expect(next.yoursLimit).toBe(DEFAULT_YOURS_INITIAL_CAP + DEFAULT_YOURS_STEP);
    expect(next.fetchLimit).toBe(100);
  });

  it('reveals the final cached page of an exact-50 result set without triggering an unnecessary catalog fetch', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `db-${i + 1}`);
    let state = createPaginatedSearchState('rice', 'all');

    // Step 10 -> 25 -> 40 -> 50 locally when hasMoreFromSource is false.
    for (const expectedVisible of [25, 40, 50]) {
      const slice = computeBucketDisclosureSlice(fifty, state.disclosure.databaseLimit, false, DEFAULT_DATABASE_STEP);
      const transition = planShowMoreTransition(state, 'rice', 'all', 'database', {
        revealCount: slice.nextRevealCount,
        hasMoreFromSource: false,
        needsMoreFromSource: slice.needsMoreFromSource,
      });
      expect(transition.fetchTargetLimit).toBeNull();
      state = transition.state;
      expect(state.disclosure.databaseLimit).toBe(expectedVisible);
      expect(state.disclosure.fetchLimit).toBe(50);
    }
  });

  it('persists scope resets across query return (rice -> oats -> rice) and route-driven filter changes', () => {
    let state = createPaginatedSearchState('rice', 'all');
    state = planShowMoreTransition(state, 'rice', 'all', 'database', {
      revealCount: 15,
      hasMoreFromSource: true,
      needsMoreFromSource: false,
    }).state;
    expect(state.disclosure.databaseLimit).toBe(25);

    // Switching to oats persists a fresh scope state.
    state = syncPaginatedSearchScope(state, 'oats', 'all');
    expect(state.scopeKey).toBe(makeSearchScopeKey('oats', 'all'));
    expect(state.disclosure.databaseLimit).toBe(DEFAULT_DATABASE_INITIAL_CAP);

    // Returning to rice must NOT resurrect the old 25-row cap.
    state = syncPaginatedSearchScope(state, 'rice', 'all');
    expect(state.disclosure.databaseLimit).toBe(DEFAULT_DATABASE_INITIAL_CAP);

    // Route-driven filter switch (All -> Meals) also resets disclosure and clears pending/failed fetches.
    const pendingMeals = planShowMoreTransition(state, 'rice', 'all', 'database', {
      revealCount: 15,
      hasMoreFromSource: true,
      needsMoreFromSource: true,
    }).state;
    expect(pendingMeals.pendingRequest).not.toBeNull();
    const switchedFilter = syncPaginatedSearchScope(pendingMeals, 'rice', 'meal');
    expect(switchedFilter.scopeKey).toBe(makeSearchScopeKey('rice', 'meal'));
    expect(switchedFilter.pendingRequest).toBeNull();
    expect(switchedFilter.disclosure.yoursLimit).toBe(DEFAULT_YOURS_INITIAL_CAP);
  });

  it('preserves committed disclosure on failed page fetch, blocks duplicate taps, retries the same limit, and never revives spinner on revision refresh', () => {
    let state = createPaginatedSearchState('chicken', 'all');
    // Advance locally to 40 of 50+
    state = planShowMoreTransition(state, 'chicken', 'all', 'database', { revealCount: 15, hasMoreFromSource: true, needsMoreFromSource: false }).state;
    state = planShowMoreTransition(state, 'chicken', 'all', 'database', { revealCount: 15, hasMoreFromSource: true, needsMoreFromSource: false }).state;
    expect(state.disclosure.databaseLimit).toBe(40);
    expect(state.disclosure.fetchLimit).toBe(50);

    // Next tap requires fetching limit 100, but committed disclosure stays at 40 / 50 while in flight.
    const started = planShowMoreTransition(state, 'chicken', 'all', 'database', {
      revealCount: 15,
      hasMoreFromSource: true,
      needsMoreFromSource: true,
    });
    expect(started.fetchTargetLimit).toBe(100);
    expect(started.state.disclosure.databaseLimit).toBe(40);
    expect(started.state.disclosure.fetchLimit).toBe(50);
    expect(started.state.pendingRequest?.targetFetchLimit).toBe(100);

    // Duplicate tap while in flight is ignored.
    const duplicate = planShowMoreTransition(started.state, 'chicken', 'all', 'database', {
      revealCount: 15,
      hasMoreFromSource: true,
      needsMoreFromSource: true,
    });
    expect(duplicate.fetchTargetLimit).toBeNull();
    expect(duplicate.state).toBe(started.state);

    // Fetch fails: pending clears, disclosure stays at 40 / 50, error attaches to database bucket.
    const failed = failShowMore(started.state, started.state.scopeKey, 'SQLITE_BUSY');
    expect(failed.pendingRequest).toBeNull();
    expect(failed.failedRequest).toEqual({
      scopeKey: 'chicken',
      bucket: 'database',
      error: 'SQLITE_BUSY',
    });
    expect(failed.disclosure.databaseLimit).toBe(40);
    expect(failed.disclosure.fetchLimit).toBe(50);

    // A same-query revision refresh after failure keeps pendingRequest null (no revived spinner).
    const afterRevision = clearPendingShowMore(failed);
    expect(afterRevision.pendingRequest).toBeNull();

    // Retrying requests the EXACT same target limit (100, not 150) and commits 55 / 100 on success.
    const retried = planShowMoreTransition(afterRevision, 'chicken', 'all', 'database', {
      revealCount: 15,
      hasMoreFromSource: true,
      needsMoreFromSource: true,
    });
    expect(retried.fetchTargetLimit).toBe(100);
    expect(retried.state.failedRequest).toBeNull();

    const committed = commitShowMore(retried.state, retried.state.scopeKey, 100);
    expect(committed.pendingRequest).toBeNull();
    expect(committed.disclosure.databaseLimit).toBe(55);
    expect(committed.disclosure.fetchLimit).toBe(100);
  });

  it('reconcileCompositeMealPreview blocks stale meal previews and updates when template version advances', () => {
    const baseNutrients = {
      kcal: 100, protein_g: 5, carbs_g: 10, fat_g: 4,
      fiber_g: null, sugar_g: null, sat_fat_g: null, sodium_mg: null, calcium_mg: null, iron_mg: null, potassium_mg: null,
    };
    const ordinaryFood = {
      id: 'food-1', name: 'Oats', brand: null, category: null, prep_state: 'raw' as const,
      basis: 'per_100g' as const, serving_g: 100, serving_ml: null, nutrients: baseNutrients,
      units: [], provenance_kind: 'user' as const, source_pack_id: null, source_id: null, source_version: null,
    };
    expect(reconcileCompositeMealPreview(ordinaryFood, { loading: true, value: undefined }, () => ordinaryFood))
      .toEqual({ food: ordinaryFood, ready: true });

    const staleMealFood = {
      ...ordinaryFood,
      id: 'meal:11111111-1111-4111-8111-111111111111',
      basis: 'per_serving' as const,
      source_version: '1',
    };
    const updatedMealFood = { ...staleMealFood, nutrients: { ...baseNutrients, kcal: 300 }, source_version: '2' };
    const updatedTemplate = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Saved Bowl',
      version: 2,
      ingredients: [{ food: ordinaryFood, quantity: { amount: 300, unit: 'g' } }],
      cooked_weight_g: null,
      servings_count: 1,
      notes: null,
      pinned: false,
      use_count: 0,
      last_used_at: null,
    };

    expect(reconcileCompositeMealPreview(staleMealFood, { loading: true, value: updatedTemplate }, () => updatedMealFood))
      .toEqual({ food: staleMealFood, ready: false });
    expect(reconcileCompositeMealPreview(staleMealFood, { loading: false, value: null }, () => updatedMealFood))
      .toEqual({ food: staleMealFood, ready: false });
    expect(reconcileCompositeMealPreview(staleMealFood, { loading: false, value: updatedTemplate }, () => updatedMealFood))
      .toEqual({ food: updatedMealFood, ready: true });
    expect(reconcileCompositeMealPreview(updatedMealFood, { loading: false, value: updatedTemplate }, () => staleMealFood))
      .toEqual({ food: updatedMealFood, ready: true });
  });

  it('hoisted portion draft preserves edits across scroll-away remount and resets on scope change', () => {
    const scope = 'user:oats:Breakfast:2026-11-23:usual:';
    let hoisted = patchHoistedPortionDraft(null, scope, { quantity: { amount: 80, unit: 'g' } });
    hoisted = patchHoistedPortionDraft(hoisted, scope, { typedState: { unit: 'g', value: '125' } });
    hoisted = patchHoistedPortionDraft(hoisted, scope, { selectedMeals: ['Breakfast', 'Snack'], addingUnit: true });

    // Remounting the row within the same food/date/meal scope restores every unfinished edit.
    expect(readHoistedPortionDraft(hoisted, scope)).toEqual({
      scope,
      quantity: { amount: 80, unit: 'g' },
      typedState: { unit: 'g', value: '125' },
      selectedMeals: ['Breakfast', 'Snack'],
      addingUnit: true,
    });
    // Changing date or destination meal isolates the old draft.
    expect(readHoistedPortionDraft(hoisted, 'user:oats:Lunch:2026-11-23:usual:')).toBeNull();
    expect(readHoistedPortionDraft(hoisted, 'user:oats:Breakfast:2026-11-24:usual:')).toBeNull();
  });

  it('createSingleFlightCoalescer runs the first query immediately, aborts superseded work and coalesces rapid typing', async () => {
    const executed: string[] = [];
    const signals: AbortSignal[] = [];
    const resolvers: (() => void)[] = [];
    const coalescer = createSingleFlightCoalescer<string>(
      (query, signal) => new Promise<void>(resolve => {
        executed.push(query);
        signals.push(signal);
        resolvers.push(resolve);
      }),
    );

    // Rapid typing: first keystroke starts immediately, intermediate ones coalesce to only the latest.
    coalescer.schedule('c');
    coalescer.schedule('ch');
    coalescer.schedule('chi');
    coalescer.schedule('chicken');
    expect(executed).toEqual(['c']);
    expect(signals[0]?.aborted).toBe(true);

    // Completing the aborted first query launches only 'chicken' (skipping 'ch' and 'chi').
    resolvers[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(executed).toEqual(['c', 'chicken']);
    expect(signals[1]?.aborted).toBe(false);

    coalescer.dispose();
    expect(signals[1]?.aborted).toBe(true);
  });
});
