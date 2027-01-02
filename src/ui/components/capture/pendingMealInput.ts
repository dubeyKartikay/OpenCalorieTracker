import type { PickedMealImage } from './PhotoPicker';

export type PendingMealInput = {
  /** Target meal section; omit to use the screen's default meal (e.g. time-of-day on Today). */
  meal?: string | undefined;
  date?: string | undefined;
  returnTab: 'today' | 'history';
  source?: 'camera' | 'library' | 'share' | undefined;
} & ({ photo: PickedMealImage; note?: string | undefined } | { text: string; autoSubmit?: boolean | undefined });

let pendingMealInput: PendingMealInput | null = null;
let pendingMealNotice: string | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors so other subscribers are still notified.
    }
  }
}

/** Stores a photo, OS share, or library query in memory for Today or History to pick up. */
export function setPendingMealInput(handoff: PendingMealInput | null): void {
  pendingMealInput = handoff;
  if (handoff) {
    pendingMealNotice = null;
    notifyListeners();
  }
}

/** Consumes and clears input for the matching destination tab. */
export function consumePendingMealInput(expectedTab: 'today' | 'history'): PendingMealInput | null {
  const current = pendingMealInput;
  if (!current) return null;
  if (current.returnTab !== expectedTab) return null;
  pendingMealInput = null;
  return current;
}

/** Queues a one-shot notice (e.g. when a shared image failed to load) for Today. */
export function setPendingMealNotice(message: string | null): void {
  pendingMealNotice = message?.trim() || null;
  if (pendingMealNotice) notifyListeners();
}

export function consumePendingMealNotice(): string | null {
  const current = pendingMealNotice;
  if (!current) return null;
  pendingMealNotice = null;
  return current;
}

/** Subscribes to newly queued meal inputs or notices while a screen is already focused. */
export function subscribePendingMealInput(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
