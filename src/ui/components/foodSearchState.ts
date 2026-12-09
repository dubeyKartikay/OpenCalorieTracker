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
 * Ensures an expanded row key stays active only when search results are settled
 * and still contain that row. Prevents stale keys from consuming Back presses.
 */
export function reconcileExpandedFoodKey(
  expandedKey: string | null,
  visibleKeys: ReadonlySet<string>,
  searchPending: boolean,
): string | null {
  if (!expandedKey || searchPending) return null;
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

/**
 * Runs a food-add commit inside the composer's single-flight lock so switching
 * rows or unmounting an individual row editor cannot drop completion or start
 * a competing write. Late completions from closed/reopened sessions are ignored.
 */
export async function runSessionGuardedAdd({
  session,
  getCurrentSession,
  runExclusive,
  commit,
  onCommitted,
}: SessionGuardedAddOptions): Promise<boolean> {
  if (getCurrentSession() !== session) return false;
  let committed = false;
  await runExclusive(async () => {
    if (getCurrentSession() !== session) return;
    await commit();
    committed = true;
  });
  if (committed && getCurrentSession() === session) {
    onCommitted();
    return true;
  }
  return false;
}
