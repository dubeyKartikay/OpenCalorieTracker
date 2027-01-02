import type { PickedMealImage } from './PhotoPicker';

export interface SharedImageIntakePayload {
  id: string;
  uri: string;
  imageDataUrl: string;
  width: number;
  height: number;
  text?: string | null;
}

export type SharedImageIntakeResult =
  | ({ status: 'image' } & SharedImageIntakePayload)
  | { status: 'error'; id: string; message: string };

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

/**
 * Pure coordinator for an incoming OS share result: deduplicates by share ID,
 * queues either the photo or buffered error notice, and reports whether the
 * router should navigate to Today (deferring navigation while onboarding is incomplete).
 */
export function applySharedImageResult(
  result: SharedImageIntakeResult | null,
  handledIds: Set<string>,
  options: { onboardingCompleted: boolean; pathname: string },
): { handled: boolean; shouldNavigateToToday: boolean } {
  if (!result || handledIds.has(result.id)) {
    return { handled: false, shouldNavigateToToday: false };
  }
  handledIds.add(result.id);
  if (handledIds.size > 32) {
    const oldest = handledIds.values().next().value;
    if (oldest) handledIds.delete(oldest);
  }
  const onToday = options.pathname === '/' || options.pathname === '/index';
  const shouldNavigateToToday = options.onboardingCompleted && !onToday;

  if (result.status === 'error') {
    setPendingMealNotice(result.message || 'This shared photo could not be loaded.');
    return { handled: true, shouldNavigateToToday };
  }
  if (!result.imageDataUrl) {
    setPendingMealNotice('This shared photo could not be loaded.');
    return { handled: true, shouldNavigateToToday };
  }

  setPendingMealInput({
    photo: {
      uri: result.uri,
      imageDataUrl: result.imageDataUrl,
      width: result.width,
      height: result.height,
    },
    ...(result.text ? { note: result.text } : {}),
    returnTab: 'today',
    source: 'share',
  });
  return { handled: true, shouldNavigateToToday };
}
