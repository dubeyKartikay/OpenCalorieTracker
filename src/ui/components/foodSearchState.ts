import { parseCalorieQuery, type EnergyUnit } from '../../catalog/calorieQuery';
import type { Quantity } from '../../domain';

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

/** True when the catalog search will run in calorie-matching mode for this query. */
export function isCalorieSearchQuery(liveQuery: string, energyUnit: EnergyUnit): boolean {
  const normalized = liveQuery.trim();
  if (!normalized) return false;
  return parseCalorieQuery(normalized, energyUnit) !== null;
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

export interface RowPortionResolutionInput {
  chosen: Quantity | null;
  loggedQuantity: Quantity | null;
  learnedPortion: Quantity | null;
  usualPortion: Quantity;
  preferDefaultPortion: boolean;
}

/**
 * Selects the resting / initial portion for a food row.
 * Calorie queries seed from the matched default serving (`usualPortion`) so a
 * 450 kcal match isn't overridden by a half-serving logged in another meal.
 */
export function resolveRowInitialPortion({
  chosen,
  loggedQuantity,
  learnedPortion,
  usualPortion,
  preferDefaultPortion,
}: RowPortionResolutionInput): Quantity {
  if (chosen) return chosen;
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

/**
 * Advances one bucket by its step size and bumps the catalog `fetchLimit` only
 * when the requested window reaches past the currently loaded pool.
 */
export function advanceBucketDisclosure(
  state: SearchDisclosureState,
  activeQuery: string,
  bucket: SearchBucket,
  options?: {
    needsMoreFromSource?: boolean | undefined;
    config?: SearchDisclosureConfig | undefined;
  },
): SearchDisclosureState {
  const cfg = normalizeSearchDisclosureConfig(options?.config);
  const current = resolveDisclosureState(state, activeQuery, cfg);
  const nextBucketLimit = bucket === 'yours'
    ? current.yoursLimit + cfg.yoursStep
    : current.databaseLimit + cfg.databaseStep;
  const shouldFetchMore = Boolean(options?.needsMoreFromSource) || nextBucketLimit > current.fetchLimit;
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
