/**
 * Total one-shot playback duration of `assets/onboarding-intro.gif` (3020ms)
 * plus a short buffer so the swap to the static mark happens after the final
 * frame has settled.
 */
export const LAUNCH_BRAND_INTRO_DURATION_MS = 3050;

/**
 * Safety bound for releasing a hidden, unloaded intro instance if startup
 * completes and `onLoad` never fires.
 */
export const LAUNCH_BRAND_HIDDEN_FALLBACK_MS = 3050;

export const LAUNCH_BRAND_HEIGHT_RATIO = 0.26;
export const LAUNCH_BRAND_MAX_HEIGHT = 164;
export const LAUNCH_BRAND_MAX_WIDTH = 328;

export type LaunchBrandSettleTimerMode = 'none' | 'playback' | 'hidden-fallback';

export interface LaunchBrandStateInput {
  visible: boolean;
  introLoaded: boolean;
  introFailed: boolean;
  playbackDone: boolean;
  introUnmounted: boolean;
  markLoaded: boolean;
  markFailed: boolean;
  reducedMotion: boolean;
}

export interface LaunchBrandRenderState {
  shouldRender: boolean;
  showIntro: boolean;
  introVisible: boolean;
  showMark: boolean;
  markVisible: boolean;
  showTextFallback: boolean;
  settleTimerMode: LaunchBrandSettleTimerMode;
}

export function getLaunchBrandHeight(windowHeight: number): number {
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) return 0;
  return Math.min(windowHeight * LAUNCH_BRAND_HEIGHT_RATIO, LAUNCH_BRAND_MAX_HEIGHT);
}

/**
 * Coordinates the launch GIF -> static PNG handoff without blank flashes,
 * cut-short playback, or unexpected replays:
 * - Keeps the GIF mounted (hidden) across startup-to-onboarding transitions
 *   until playback settles or reduced motion is enabled.
 * - Treats `introUnmounted` as terminal so toggling Reduce Motion off later
 *   never replays a removed GIF or starts a stale timer.
 * - Starts the playback settle timer strictly from `introLoaded` (separate from
 *   the hidden unloaded fallback timer) so `hide -> load -> show` never cuts
 *   playback short.
 * - Shows the Tokyo Night wordmark until the active image layer loads (or when
 *   both assets fail), and keeps the GIF visible during the GIF -> PNG swap
 *   until the current PNG instance reports `onLoad`.
 */
export function resolveLaunchBrandState({
  visible,
  introLoaded,
  introFailed,
  playbackDone,
  introUnmounted,
  markLoaded,
  markFailed,
  reducedMotion,
}: LaunchBrandStateInput): LaunchBrandRenderState {
  const introSettled = reducedMotion || playbackDone || introFailed || introUnmounted;
  const shouldRender = visible || !introSettled;

  let settleTimerMode: LaunchBrandSettleTimerMode = 'none';
  if (!introSettled) {
    if (introLoaded) {
      settleTimerMode = 'playback';
    } else if (!visible) {
      settleTimerMode = 'hidden-fallback';
    }
  }

  const showMark = shouldRender && !markFailed;
  const showIntro =
    shouldRender &&
    !reducedMotion &&
    !introFailed &&
    !introUnmounted &&
    (!introSettled || !markLoaded);
  const introVisible = showIntro && introLoaded && !(introSettled && markLoaded);
  const markVisible = showMark && markLoaded && introSettled;
  const showTextFallback = shouldRender && !introVisible && !markVisible;

  return {
    shouldRender,
    showIntro,
    introVisible,
    showMark,
    markVisible,
    showTextFallback,
    settleTimerMode,
  };
}

export interface LaunchBrandTimerCoordinator {
  markIntroLoaded(): void;
  sync(mode: LaunchBrandSettleTimerMode, onSettle: () => void): void;
  dispose(): void;
}

/**
 * Generation-guarded settle timer coordinator.
 *
 * Ensures that if `onLoad` fires right before a `hidden-fallback` timeout
 * expires (before React's effect cleanup runs), the stale fallback callback is
 * ignored and the full playback duration still runs from `onLoad`.
 */
export function createLaunchBrandTimerCoordinator(
  playbackDelayMs = LAUNCH_BRAND_INTRO_DURATION_MS,
  hiddenFallbackDelayMs = LAUNCH_BRAND_HIDDEN_FALLBACK_MS,
): LaunchBrandTimerCoordinator {
  let generation = 0;
  let introLoaded = false;
  let activeMode: LaunchBrandSettleTimerMode = 'none';
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    markIntroLoaded() {
      introLoaded = true;
      if (activeMode === 'hidden-fallback') {
        generation += 1;
        clearTimer();
        activeMode = 'none';
      }
    },
    sync(mode, onSettle) {
      if (mode === activeMode && (mode === 'none' || timer !== null)) return;
      generation += 1;
      clearTimer();
      activeMode = mode;
      if (mode === 'none') return;
      if (mode === 'hidden-fallback' && introLoaded) {
        activeMode = 'none';
        return;
      }
      const scheduledGeneration = generation;
      const delayMs = mode === 'playback' ? playbackDelayMs : hiddenFallbackDelayMs;
      timer = setTimeout(() => {
        timer = null;
        if (generation !== scheduledGeneration) return;
        if (mode === 'hidden-fallback' && introLoaded) return;
        activeMode = 'none';
        onSettle();
      }, delayMs);
    },
    dispose() {
      generation += 1;
      clearTimer();
      activeMode = 'none';
    },
  };
}
