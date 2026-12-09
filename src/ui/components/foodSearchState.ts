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
