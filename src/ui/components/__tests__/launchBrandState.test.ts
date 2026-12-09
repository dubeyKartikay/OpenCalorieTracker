import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLaunchBrandTimerCoordinator,
  getLaunchBrandHeight,
  LAUNCH_BRAND_HIDDEN_FALLBACK_MS,
  LAUNCH_BRAND_INTRO_DURATION_MS,
  resolveLaunchBrandState,
  type LaunchBrandStateInput,
} from '../launchBrandState';

function state(overrides: Partial<LaunchBrandStateInput> = {}) {
  return resolveLaunchBrandState({
    visible: true,
    introLoaded: false,
    introFailed: false,
    playbackDone: false,
    introUnmounted: false,
    markLoaded: false,
    markFailed: false,
    reducedMotion: false,
    ...overrides,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('getLaunchBrandHeight', () => {
  it('scales proportionally on shorter viewports and caps at 164pt on tall viewports', () => {
    expect(getLaunchBrandHeight(400)).toBeCloseTo(104);
    expect(getLaunchBrandHeight(844)).toBe(164);
    expect(getLaunchBrandHeight(0)).toBe(0);
    expect(getLaunchBrandHeight(-100)).toBe(0);
    expect(getLaunchBrandHeight(Number.NaN)).toBe(0);
  });
});

describe('resolveLaunchBrandState', () => {
  it('shows the text wordmark while the intro GIF is still loading and waits for onLoad before starting playback timer', () => {
    expect(state()).toEqual({
      shouldRender: true,
      showIntro: true,
      introVisible: false,
      showMark: true,
      markVisible: false,
      showTextFallback: true,
      settleTimerMode: 'none',
    });

    // Even if the small static PNG finishes loading first, keep the text wordmark
    // (which matches frame 0) until the intro GIF is ready instead of flashing the final logo early.
    expect(state({ markLoaded: true })).toEqual({
      shouldRender: true,
      showIntro: true,
      introVisible: false,
      showMark: true,
      markVisible: false,
      showTextFallback: true,
      settleTimerMode: 'none',
    });
  });

  it('uses a separate hidden-fallback timer when unloaded and switches to playback timer on load (hide -> load -> show)', () => {
    expect(state({ visible: false, introLoaded: false })).toMatchObject({
      shouldRender: true,
      showIntro: true,
      settleTimerMode: 'hidden-fallback',
    });

    expect(state({ visible: false, introLoaded: true })).toMatchObject({
      shouldRender: true,
      showIntro: true,
      introVisible: true,
      settleTimerMode: 'playback',
    });

    expect(state({ visible: true, introLoaded: true })).toMatchObject({
      shouldRender: true,
      showIntro: true,
      introVisible: true,
      settleTimerMode: 'playback',
    });
  });

  it('keeps the GIF visible until the static PNG finishes loading so the swap never flashes blank', () => {
    expect(state({ introLoaded: true, playbackDone: true, markLoaded: false })).toEqual({
      shouldRender: true,
      showIntro: true,
      introVisible: true,
      showMark: true,
      markVisible: false,
      showTextFallback: false,
      settleTimerMode: 'none',
    });

    expect(state({ introLoaded: true, playbackDone: true, markLoaded: true })).toEqual({
      shouldRender: true,
      showIntro: false,
      introVisible: false,
      showMark: true,
      markVisible: true,
      showTextFallback: false,
      settleTimerMode: 'none',
    });
  });

  it('keeps the settled GIF visible if the static PNG fails to load', () => {
    expect(state({ introLoaded: true, playbackDone: true, markFailed: true })).toEqual({
      shouldRender: true,
      showIntro: true,
      introVisible: true,
      showMark: false,
      markVisible: false,
      showTextFallback: false,
      settleTimerMode: 'none',
    });
  });

  it('falls back to the text wordmark when neither asset is available', () => {
    expect(state({ introFailed: true, markFailed: true })).toEqual({
      shouldRender: true,
      showIntro: false,
      introVisible: false,
      showMark: false,
      markVisible: false,
      showTextFallback: true,
      settleTimerMode: 'none',
    });
    expect(state({ reducedMotion: true, markFailed: true })).toEqual({
      shouldRender: true,
      showIntro: false,
      introVisible: false,
      showMark: false,
      markVisible: false,
      showTextFallback: true,
      settleTimerMode: 'none',
    });
  });

  it('unmounts when hidden after settling and shows wordmark until the remounted PNG loads when returning to Step 1', () => {
    expect(state({ visible: false, introLoaded: true, playbackDone: true, markLoaded: true })).toEqual({
      shouldRender: false,
      showIntro: false,
      introVisible: false,
      showMark: false,
      markVisible: false,
      showTextFallback: false,
      settleTimerMode: 'none',
    });

    // Returning to Step 1 after unmounting resets markLoaded; show wordmark until fresh PNG loads, never replay GIF.
    expect(state({ visible: true, introLoaded: true, playbackDone: true, introUnmounted: true, markLoaded: false })).toEqual({
      shouldRender: true,
      showIntro: false,
      introVisible: false,
      showMark: true,
      markVisible: false,
      showTextFallback: true,
      settleTimerMode: 'none',
    });

    expect(state({ visible: true, introLoaded: true, playbackDone: true, introUnmounted: true, markLoaded: true })).toEqual({
      shouldRender: true,
      showIntro: false,
      introVisible: false,
      showMark: true,
      markVisible: true,
      showTextFallback: false,
      settleTimerMode: 'none',
    });
  });

  it('treats introUnmounted as terminal even if Reduce Motion is toggled back off before playbackDone', () => {
    // Reduce Motion enabled -> intro unmounted.
    expect(state({ visible: true, reducedMotion: true, markLoaded: true })).toMatchObject({
      showIntro: false,
      markVisible: true,
      settleTimerMode: 'none',
    });

    // Reduce Motion disabled later -> introUnmounted stays terminal (no GIF replay, no stale timer).
    expect(
      state({
        visible: true,
        introLoaded: true,
        playbackDone: false,
        introUnmounted: true,
        markLoaded: true,
        reducedMotion: false,
      }),
    ).toEqual({
      shouldRender: true,
      showIntro: false,
      introVisible: false,
      showMark: true,
      markVisible: true,
      showTextFallback: false,
      settleTimerMode: 'none',
    });
  });

  it('uses the static mark immediately and never starts a timer under reduced motion', () => {
    expect(state({ visible: true, reducedMotion: true, markLoaded: true })).toEqual({
      shouldRender: true,
      showIntro: false,
      introVisible: false,
      showMark: true,
      markVisible: true,
      showTextFallback: false,
      settleTimerMode: 'none',
    });
    expect(state({ visible: false, reducedMotion: true })).toEqual({
      shouldRender: false,
      showIntro: false,
      introVisible: false,
      showMark: false,
      markVisible: false,
      showTextFallback: false,
      settleTimerMode: 'none',
    });
  });
});

describe('createLaunchBrandTimerCoordinator', () => {
  it('cancels a near-deadline hidden-fallback timer synchronously on onLoad and runs the full playback duration', () => {
    vi.useFakeTimers();
    const onSettle = vi.fn();
    const coordinator = createLaunchBrandTimerCoordinator();

    // Hidden while unloaded starts the fallback timer.
    coordinator.sync('hidden-fallback', onSettle);
    vi.advanceTimersByTime(LAUNCH_BRAND_HIDDEN_FALLBACK_MS - 10);
    expect(onSettle).not.toHaveBeenCalled();

    // onLoad fires right before the fallback deadline, before React effect sync runs.
    coordinator.markIntroLoaded();
    vi.advanceTimersByTime(20);
    expect(onSettle).not.toHaveBeenCalled();

    // React effect syncs to 'playback' mode and starts the full playback duration.
    coordinator.sync('playback', onSettle);
    vi.advanceTimersByTime(LAUNCH_BRAND_INTRO_DURATION_MS - 1);
    expect(onSettle).not.toHaveBeenCalled();

    // Keeping 'playback' mode across hide -> show does not reset the deadline.
    coordinator.sync('playback', onSettle);
    vi.advanceTimersByTime(1);
    expect(onSettle).toHaveBeenCalledTimes(1);

    coordinator.dispose();
  });

  it('releases an unloaded hidden instance once the fallback timeout expires', () => {
    vi.useFakeTimers();
    const onSettle = vi.fn();
    const coordinator = createLaunchBrandTimerCoordinator();

    coordinator.sync('hidden-fallback', onSettle);
    vi.advanceTimersByTime(LAUNCH_BRAND_HIDDEN_FALLBACK_MS - 1);
    expect(onSettle).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onSettle).toHaveBeenCalledTimes(1);

    coordinator.dispose();
  });
});
