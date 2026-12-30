import { parseCalorieQuery, type EnergyUnit } from '../../catalog/calorieQuery';
import { parseNutrientIntentQuery } from '../../catalog/intentQuery';
import { resolveRequestedPortionForFood } from '../../catalog/quantityQuery';
import type { SearchKind } from '../../catalog/types';
import type { FoodRecord, MealTemplate, Quantity } from '../../domain';

export { resolveRequestedPortionForFood };

/**
 * Safely parses the JSON array stored under `libraryVisualPins`.
 * Malformed or non-array payloads fail closed for pinning (`valid: false`)
 * without breaking food logging or other shared list metadata.
 */
export function parsePinIdList(rawJson: string | null | undefined): { pinIds: Set<string>; valid: boolean } {
  if (rawJson == null) {
    return { pinIds: new Set<string>(), valid: true };
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
      return { pinIds: new Set<string>(), valid: false };
    }
    return { pinIds: new Set<string>(parsed), valid: true };
  } catch {
    return { pinIds: new Set<string>(), valid: false };
  }
}

/**
 * True when rendered search results belong to a different query than `liveQuery`
 * (during input debounce or before the new query key takes over), and false during
 * same-query revision refreshes (e.g. saving a personal unit or toggling a pin).
 */
export function isStaleQueryResults(
  liveQuery: string,
  resolvedKey: string | undefined,
  debouncing: boolean,
): boolean {
  const normalized = liveQuery.trim();
  if (!normalized) return false;
  return debouncing || resolvedKey !== normalized;
}

/** True when the catalog search will run in calorie-matching or calorie-ceiling mode for this query. */
export function isCalorieSearchQuery(liveQuery: string, energyUnit: EnergyUnit): boolean {
  const normalized = liveQuery.trim();
  if (!normalized) return false;
  if (parseCalorieQuery(normalized, energyUnit) !== null) return true;
  return parseNutrientIntentQuery(normalized, energyUnit)?.maxServingKcal !== undefined;
}

/**
 * Ensures an expanded row key stays active only when search results belong to the
 * current query and still contain that row. Keeps the row mounted across same-query
 * revision refreshes while clearing stale keys when results change.
 */
export function reconcileExpandedFoodKey(
  expandedKey: string | null,
  visibleKeys: ReadonlySet<string>,
  staleQuery: boolean,
): string | null {
  if (!expandedKey || staleQuery) return null;
  return visibleKeys.has(expandedKey) ? expandedKey : null;
}

export interface ScopedPortionChoice {
  scope: string;
  quantity: Quantity;
}

/**
 * Clears a row's manual portion choice whenever the active portion scope changes
 * (e.g. changing `"30 g …"` -> `"60 g …"` -> `"30 g …"` must not revive the earlier manual edit),
 * while preserving it across same-scope refreshes and Show More pagination.
 */
export function reconcilePortionChoiceScope(
  current: ScopedPortionChoice | null,
  prevScope: string,
  nextScope: string,
): ScopedPortionChoice | null {
  if (prevScope !== nextScope) return null;
  return current?.scope === nextScope ? current : null;
}

export interface RowPortionResolutionInput {
  chosen: Quantity | null;
  requestedPortion?: Quantity | null | undefined;
  loggedQuantity: Quantity | null;
  learnedPortion: Quantity | null;
  usualPortion: Quantity;
  preferDefaultPortion: boolean;
}

/**
 * Selects the resting / initial portion for a food row.
 * Explicit query servings (e.g. "30 g Cadbury Dairy Milk") override previous
 * logged/learned portions and the default serving when supported by the food.
 * Calorie queries seed from the matched default serving (`usualPortion`) so a
 * 450 kcal match isn't overridden by a half-serving logged in another meal.
 */
export function resolveRowInitialPortion({
  chosen,
  requestedPortion,
  loggedQuantity,
  learnedPortion,
  usualPortion,
  preferDefaultPortion,
}: RowPortionResolutionInput): Quantity {
  if (chosen) return chosen;
  if (requestedPortion) return requestedPortion;
  if (preferDefaultPortion) return usualPortion;
  return loggedQuantity ?? learnedPortion ?? usualPortion;
}

export interface SessionGuardedAddOptions {
  session: number;
  getCurrentSession: () => number;
  runExclusive: (task: () => Promise<void>) => Promise<void>;
  commit: () => Promise<void>;
  onCommitted: () => void;
}

export interface SessionGuardedAddResult {
  committed: boolean;
  error: string | null;
}

/**
 * Runs a food-add commit inside the composer's single-flight lock so switching
 * rows or unmounting an individual row editor cannot drop completion or start
 * a competing write. Late completions from closed/reopened sessions are ignored,
 * and write errors are returned so the submitting row can show them inline.
 */
export async function runSessionGuardedAdd({
  session,
  getCurrentSession,
  runExclusive,
  commit,
  onCommitted,
}: SessionGuardedAddOptions): Promise<SessionGuardedAddResult> {
  if (getCurrentSession() !== session) {
    return { committed: false, error: null };
  }
  let committed = false;
  let error: string | null = null;
  await runExclusive(async () => {
    if (getCurrentSession() !== session) return;
    try {
      await commit();
      committed = true;
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
      throw reason;
    }
  });
  if (committed && getCurrentSession() === session) {
    onCommitted();
    return { committed: true, error: null };
  }
  return { committed: false, error };
}

export const DEFAULT_YOURS_INITIAL_CAP = 5;
export const DEFAULT_YOURS_STEP = 10;
export const DEFAULT_DATABASE_INITIAL_CAP = 10;
export const DEFAULT_DATABASE_STEP = 15;
export const DEFAULT_SEARCH_FETCH_STEP = 50;

export type SearchBucket = 'yours' | 'database';

export interface SearchDisclosureConfig {
  yoursInitial?: number | undefined;
  yoursStep?: number | undefined;
  databaseInitial?: number | undefined;
  databaseStep?: number | undefined;
  fetchStep?: number | undefined;
}

export interface NormalizedSearchDisclosureConfig {
  yoursInitial: number;
  yoursStep: number;
  databaseInitial: number;
  databaseStep: number;
  fetchStep: number;
}

export interface SearchDisclosureState {
  query: string;
  yoursLimit: number;
  databaseLimit: number;
  fetchLimit: number;
}

export interface BucketDisclosureSlice<T> {
  visible: T[];
  totalLoaded: number;
  remainingLoaded: number;
  hasMore: boolean;
  nextRevealCount: number;
  needsMoreFromSource: boolean;
  buttonLabel: string | null;
  sectionCountLabel: string;
}

export function normalizeSearchDisclosureConfig(
  config?: SearchDisclosureConfig,
): NormalizedSearchDisclosureConfig {
  const yoursInitial = Math.max(1, Math.floor(config?.yoursInitial ?? DEFAULT_YOURS_INITIAL_CAP));
  const yoursStep = Math.max(1, Math.floor(config?.yoursStep ?? DEFAULT_YOURS_STEP));
  const databaseInitial = Math.max(1, Math.floor(config?.databaseInitial ?? DEFAULT_DATABASE_INITIAL_CAP));
  const databaseStep = Math.max(1, Math.floor(config?.databaseStep ?? DEFAULT_DATABASE_STEP));
  const minFetch = Math.max(yoursInitial, databaseInitial);
  const fetchStep = Math.max(minFetch, Math.floor(config?.fetchStep ?? DEFAULT_SEARCH_FETCH_STEP));
  return { yoursInitial, yoursStep, databaseInitial, databaseStep, fetchStep };
}

export function createInitialDisclosureState(
  query: string,
  config?: SearchDisclosureConfig,
): SearchDisclosureState {
  const cfg = normalizeSearchDisclosureConfig(config);
  return {
    query,
    yoursLimit: cfg.yoursInitial,
    databaseLimit: cfg.databaseInitial,
    fetchLimit: cfg.fetchStep,
  };
}

/**
 * Returns the active disclosure caps for `activeQuery`, automatically resetting
 * to initial caps whenever the normalized query changes without relying on an effect.
 */
export function resolveDisclosureState(
  state: SearchDisclosureState,
  activeQuery: string,
  config?: SearchDisclosureConfig,
): SearchDisclosureState {
  if (state.query === activeQuery) return state;
  return createInitialDisclosureState(activeQuery, config);
}

/**
 * Computes the visible slice, section header count (`5 of 12` / `10 of 50+`),
 * and explicit `Show N more` pill metadata for one search bucket.
 */
export function computeBucketDisclosureSlice<T>(
  items: readonly T[],
  visibleLimit: number,
  hasMoreFromSource: boolean,
  step: number,
): BucketDisclosureSlice<T> {
  const safeLimit = Math.max(1, Math.floor(visibleLimit));
  const safeStep = Math.max(1, Math.floor(step));
  const visible = items.slice(0, safeLimit);
  const totalLoaded = items.length;
  const remainingLoaded = Math.max(0, totalLoaded - visible.length);
  const hasMore = remainingLoaded > 0 || hasMoreFromSource;
  const nextRevealCount = !hasMore
    ? 0
    : hasMoreFromSource
      ? safeStep
      : Math.min(safeStep, remainingLoaded);
  const needsMoreFromSource = hasMoreFromSource && remainingLoaded < safeStep;
  const buttonLabel = hasMore ? `Show ${nextRevealCount} more` : null;
  const sectionCountLabel = totalLoaded === 0
    ? '0'
    : hasMore
      ? `${visible.length} of ${totalLoaded}${hasMoreFromSource ? '+' : ''}`
      : String(totalLoaded);

  return {
    visible,
    totalLoaded,
    remainingLoaded,
    hasMore,
    nextRevealCount,
    needsMoreFromSource,
    buttonLabel,
    sectionCountLabel,
  };
}

export interface PendingPageRequest {
  scopeKey: string;
  bucket: SearchBucket;
  nextYoursLimit: number;
  nextDatabaseLimit: number;
  targetFetchLimit: number;
}

export interface FailedPageRequest {
  scopeKey: string;
  bucket: SearchBucket;
  error: string;
}

export interface PaginatedSearchState {
  scopeKey: string;
  disclosure: SearchDisclosureState;
  pendingRequest: PendingPageRequest | null;
  failedRequest: FailedPageRequest | null;
}

export function makeSearchScopeKey(query: string, kind: SearchKind = 'all', exactOnly = false): string {
  const normalized = query.trim();
  if (!normalized) return '';
  const base = kind === 'all' ? normalized : `${normalized}\0${kind}`;
  return exactOnly ? `${base}\0exact` : base;
}

export function createPaginatedSearchState(
  query: string,
  kind: SearchKind = 'all',
  config?: SearchDisclosureConfig,
  exactOnly = false,
): PaginatedSearchState {
  const scopeKey = makeSearchScopeKey(query, kind, exactOnly);
  return {
    scopeKey,
    disclosure: createInitialDisclosureState(scopeKey, config),
    pendingRequest: null,
    failedRequest: null,
  };
}

/**
 * Resets disclosure and any pending/failed page request whenever the normalized
 * query or Library kind filter changes so returning to a previous query starts
 * fresh at the initial section caps.
 */
export function syncPaginatedSearchScope(
  state: PaginatedSearchState,
  query: string,
  kind: SearchKind = 'all',
  config?: SearchDisclosureConfig,
  exactOnly = false,
): PaginatedSearchState {
  const nextScopeKey = makeSearchScopeKey(query, kind, exactOnly);
  if (state.scopeKey === nextScopeKey) return state;
  return createPaginatedSearchState(query, kind, config, exactOnly);
}

/**
 * Advances one bucket by its actual reveal count (clamped to the step size) and
 * bumps the catalog `fetchLimit` only when the source reports additional rows.
 */
export function advanceBucketDisclosure(
  state: SearchDisclosureState,
  activeQuery: string,
  bucket: SearchBucket,
  options?: {
    revealCount?: number | undefined;
    hasMoreFromSource?: boolean | undefined;
    needsMoreFromSource?: boolean | undefined;
    config?: SearchDisclosureConfig | undefined;
  },
): SearchDisclosureState {
  const cfg = normalizeSearchDisclosureConfig(options?.config);
  const current = resolveDisclosureState(state, activeQuery, cfg);
  const bucketStep = bucket === 'yours' ? cfg.yoursStep : cfg.databaseStep;
  const revealDelta = options?.revealCount !== undefined
    ? Math.max(1, Math.min(bucketStep, Math.floor(options.revealCount)))
    : bucketStep;
  const currentLimit = bucket === 'yours' ? current.yoursLimit : current.databaseLimit;
  const nextBucketLimit = currentLimit + revealDelta;
  const sourceHasMore = options?.hasMoreFromSource ?? options?.needsMoreFromSource ?? true;
  const shouldFetchMore = Boolean(options?.needsMoreFromSource)
    || (Boolean(sourceHasMore) && nextBucketLimit > current.fetchLimit);
  const nextFetchLimit = shouldFetchMore
    ? Math.max(current.fetchLimit + cfg.fetchStep, nextBucketLimit)
    : current.fetchLimit;

  return {
    query: activeQuery,
    yoursLimit: bucket === 'yours' ? nextBucketLimit : current.yoursLimit,
    databaseLimit: bucket === 'database' ? nextBucketLimit : current.databaseLimit,
    fetchLimit: nextFetchLimit,
  };
}

/**
 * Pure state transition for tapping a section's `Show more` pill:
 * - Ignores duplicate taps while a page request is already in flight.
 * - Commits local-slice reveals immediately without issuing a catalog query.
 * - Keeps the committed disclosure caps intact when a catalog fetch is needed so
 *   a failure preserves visible rows and retries the exact same target limit.
 */
export function planShowMoreTransition(
  state: PaginatedSearchState,
  activeQuery: string,
  kind: SearchKind,
  bucket: SearchBucket,
  options?: {
    revealCount?: number | undefined;
    hasMoreFromSource?: boolean | undefined;
    needsMoreFromSource?: boolean | undefined;
    config?: SearchDisclosureConfig | undefined;
    exactOnly?: boolean | undefined;
  },
): { state: PaginatedSearchState; fetchTargetLimit: number | null } {
  const cfg = normalizeSearchDisclosureConfig(options?.config);
  const current = syncPaginatedSearchScope(state, activeQuery, kind, cfg, Boolean(options?.exactOnly));
  if (current.pendingRequest !== null) {
    return { state: current, fetchTargetLimit: null };
  }
  const nextDisclosure = advanceBucketDisclosure(current.disclosure, current.scopeKey, bucket, {
    ...options,
    config: cfg,
  });
  const requiresFetch = nextDisclosure.fetchLimit > current.disclosure.fetchLimit;
  if (!requiresFetch) {
    return {
      state: {
        ...current,
        disclosure: nextDisclosure,
        pendingRequest: null,
        failedRequest: current.failedRequest?.bucket === bucket ? null : current.failedRequest,
      },
      fetchTargetLimit: null,
    };
  }
  return {
    state: {
      ...current,
      pendingRequest: {
        scopeKey: current.scopeKey,
        bucket,
        nextYoursLimit: nextDisclosure.yoursLimit,
        nextDatabaseLimit: nextDisclosure.databaseLimit,
        targetFetchLimit: nextDisclosure.fetchLimit,
      },
      failedRequest: null,
    },
    fetchTargetLimit: nextDisclosure.fetchLimit,
  };
}

export function commitShowMore(
  state: PaginatedSearchState,
  scopeKey: string,
  resolvedLimit: number,
): PaginatedSearchState {
  const pending = state.pendingRequest;
  if (!pending || pending.scopeKey !== scopeKey || resolvedLimit < pending.targetFetchLimit) {
    return state;
  }
  return {
    scopeKey: state.scopeKey,
    disclosure: {
      query: state.scopeKey,
      yoursLimit: pending.nextYoursLimit,
      databaseLimit: pending.nextDatabaseLimit,
      fetchLimit: pending.targetFetchLimit,
    },
    pendingRequest: null,
    failedRequest: null,
  };
}

export function failShowMore(
  state: PaginatedSearchState,
  scopeKey: string,
  error: string,
): PaginatedSearchState {
  const pending = state.pendingRequest;
  if (!pending || pending.scopeKey !== scopeKey) {
    return state;
  }
  return {
    ...state,
    pendingRequest: null,
    failedRequest: {
      scopeKey,
      bucket: pending.bucket,
      error,
    },
  };
}

export function clearPendingShowMore(state: PaginatedSearchState): PaginatedSearchState {
  if (!state.pendingRequest) return state;
  return { ...state, pendingRequest: null };
}

/**
 * Reconciles a composite saved meal's displayed FoodRecord against its live SQLite
 * template version so synchronous previews never diverge from what confirmation logs.
 * Ordinary (non-composite) foods remain synchronous and immediately ready.
 */
export function reconcileCompositeMealPreview(
  food: FoodRecord,
  recipe: { loading: boolean; value?: MealTemplate | null | undefined },
  buildLiveFood: (template: MealTemplate, existing: FoodRecord) => FoodRecord,
): { food: FoodRecord; ready: boolean } {
  if (food.source_pack_id || !food.id.startsWith('meal:')) {
    return { food, ready: true };
  }
  if (recipe.loading || !recipe.value) {
    return { food, ready: false };
  }
  if (String(recipe.value.version) !== food.source_version) {
    return { food: buildLiveFood(recipe.value, food), ready: true };
  }
  return { food, ready: true };
}

/**
 * Hoisted inline editor draft for virtualized lists (e.g. Library FlatList) so
 * scrolling an expanded row out of the render window and back preserves edits.
 */
export interface HoistedPortionDraft {
  scope: string;
  quantity?: Quantity;
  typedState?: { unit: string; value: string } | null;
  selectedMeals?: string[];
  addingUnit?: boolean;
}

export function readHoistedPortionDraft(
  draft: HoistedPortionDraft | null | undefined,
  scope: string | undefined,
): HoistedPortionDraft | null {
  if (!draft || !scope || draft.scope !== scope) return null;
  return draft;
}

export function patchHoistedPortionDraft(
  previous: HoistedPortionDraft | null | undefined,
  scope: string,
  patch: Partial<Omit<HoistedPortionDraft, 'scope'>>,
): HoistedPortionDraft {
  const base = previous && previous.scope === scope ? previous : { scope };
  return { ...base, ...patch, scope };
}

/**
 * Leading-edge single-flight coalescer with cooperative AbortController cancellation.
 * Runs the first request immediately (0 ms delay); if newer requests arrive while one
 * is in flight, cancels the old signal and coalesces all intermediate updates so only
 * the latest waiting request runs next.
 */
export function createSingleFlightCoalescer<TReq>(
  execute: (request: TReq, signal: AbortSignal) => Promise<void>,
) {
  let inFlight = false;
  let aborted = false;
  let pending: TReq | null = null;
  let controller: AbortController | null = null;

  const launch = (request: TReq) => {
    inFlight = true;
    const ac = new AbortController();
    controller = ac;
    execute(request, ac.signal).finally(() => {
      inFlight = false;
      if (controller === ac) controller = null;
      if (aborted) return;
      const next = pending;
      pending = null;
      if (next !== null) launch(next);
    });
  };

  return {
    schedule(request: TReq) {
      aborted = false;
      controller?.abort();
      if (inFlight) {
        pending = request;
      } else {
        pending = null;
        launch(request);
      }
    },
    cancel() {
      pending = null;
      controller?.abort();
      controller = null;
    },
    dispose() {
      aborted = true;
      pending = null;
      controller?.abort();
      controller = null;
    },
  };
}
