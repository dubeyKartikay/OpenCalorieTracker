import type { PickedMealImage } from './PhotoPicker';

export type PendingMealInput = {
  meal: string;
  date?: string;
  returnTab: 'today' | 'history';
} & ({ photo: PickedMealImage } | { text: string; autoSubmit?: boolean });

let pendingMealInput: PendingMealInput | null = null;

/** Stores a photo or library query in memory for Today or History to pick up on focus. */
export function setPendingMealInput(handoff: PendingMealInput | null): void {
  pendingMealInput = handoff;
}

/** Consumes and clears input for the matching destination tab. */
export function consumePendingMealInput(expectedTab: 'today' | 'history'): PendingMealInput | null {
  const current = pendingMealInput;
  if (!current) return null;
  if (current.returnTab !== expectedTab) return null;
  pendingMealInput = null;
  return current;
}
