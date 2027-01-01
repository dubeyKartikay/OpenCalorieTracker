import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SpeechErrorEvent,
  SpeechStartOptions,
  SpeechStateEvent,
  SpeechTextEvent,
  SpeechVolumeEvent,
} from '../../../../../modules/oct-speech';

const platformState = vi.hoisted(() => ({ OS: 'web' as 'web' | 'android' | 'ios' }));

const appStateMock = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    currentState: 'active' as string,
    addEventListener(_event: string, listener: (state: string) => void) {
      listeners.add(listener);
      return {
        remove() {
          listeners.delete(listener);
        },
      };
    },
    emit(nextState: string) {
      this.currentState = nextState;
      for (const fn of listeners) fn(nextState);
    },
    reset() {
      this.currentState = 'active';
      listeners.clear();
    },
  };
});

type ListenerMap = {
  onSpeechState: Set<(e: SpeechStateEvent) => void>;
  onSpeechVolume: Set<(e: SpeechVolumeEvent) => void>;
  onSpeechPartial: Set<(e: SpeechTextEvent) => void>;
  onSpeechResult: Set<(e: SpeechTextEvent) => void>;
  onSpeechError: Set<(e: SpeechErrorEvent) => void>;
};

const nativeState = vi.hoisted(() => ({
  linked: false,
  listeners: {
    onSpeechState: new Set<(e: SpeechStateEvent) => void>(),
    onSpeechVolume: new Set<(e: SpeechVolumeEvent) => void>(),
    onSpeechPartial: new Set<(e: SpeechTextEvent) => void>(),
    onSpeechResult: new Set<(e: SpeechTextEvent) => void>(),
    onSpeechError: new Set<(e: SpeechErrorEvent) => void>(),
  } as ListenerMap,
  startCalls: [] as (SpeechStartOptions | undefined)[],
  stopCalls: [] as (number | null | undefined)[],
  cancelCalls: [] as (number | null | undefined)[],
  onGetPermission: null as null | (() => Promise<boolean>),
  onStartListening: null as null | ((options?: SpeechStartOptions) => Promise<{ sessionId: number }>),
}));

/** Minimal synchronous React hook harness with dependency tracking for testing useVoiceDictation in Node. */
const hookRuntime = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const effectDeps: (unknown[] | undefined)[] = [];
  const effectCleanups: ((() => void) | undefined)[] = [];
  const callbacks: { fn: unknown; deps: unknown[] | undefined }[] = [];
  let stateIdx = 0;
  let refIdx = 0;
  let callbackIdx = 0;
  let effectIdx = 0;

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };

  return {
    reset() {
      for (const cleanup of effectCleanups) cleanup?.();
      states.length = 0;
      refs.length = 0;
      effectDeps.length = 0;
      effectCleanups.length = 0;
      callbacks.length = 0;
      stateIdx = 0;
      refIdx = 0;
      callbackIdx = 0;
      effectIdx = 0;
    },
    beginRender() {
      stateIdx = 0;
      refIdx = 0;
      callbackIdx = 0;
      effectIdx = 0;
    },
    useState<T>(initial: T): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = initial;
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      const idx = callbackIdx++;
      const prev = callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        callbacks[idx] = { fn, deps };
        return fn;
      }
      return prev.fn as T;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectIdx++;
      const hasPrev = idx in effectDeps;
      if (hasPrev && !depsChanged(effectDeps[idx], deps)) return;
      effectCleanups[idx]?.();
      effectDeps[idx] = deps;
      const cleanup = fn();
      effectCleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined;
    },
  };
});

vi.mock('react', () => ({
  useState: hookRuntime.useState,
  useRef: hookRuntime.useRef,
  useCallback: hookRuntime.useCallback,
  useEffect: hookRuntime.useEffect,
}));

vi.mock('react-native', () => ({
  AppState: appStateMock,
  Platform: platformState,
  Keyboard: { dismiss() {} },
  Pressable: 'Pressable',
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: 'View',
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  Easing: { linear: () => 0, out: () => () => 0, in: () => () => 0, inOut: () => () => 0, quad: () => 0, cubic: () => 0 },
  Extrapolation: { CLAMP: 'clamp' },
  cancelAnimation: () => {},
  interpolate: (_v: number, _i: number[], o: number[]) => o[0] ?? 0,
  runOnJS: <T,>(fn: T) => fn,
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: <T,>(value: T) => ({ value, set() {} }),
  withDelay: (_d: number, v: unknown) => v,
  withRepeat: (v: unknown) => v,
  withSpring: (v: unknown) => v,
  withTiming: (v: unknown) => v,
}));

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: async () => {},
  selectionAsync: async () => {},
}));

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => {
    if (!nativeState.linked) return null;
    return {
      getCapability: () => ({
        available: true,
        onDeviceAvailable: true,
        platform: platformState.OS === 'ios' ? 'ios' : 'android',
        reason: null,
      }),
      getPermissionAsync: async () => (nativeState.onGetPermission ? nativeState.onGetPermission() : true),
      requestPermissionAsync: async () => true,
      startListeningAsync: async (options?: SpeechStartOptions) => {
        nativeState.startCalls.push(options);
        if (nativeState.onStartListening) return nativeState.onStartListening(options);
        return { sessionId: options?.sessionId ?? 1 };
      },
      stopListeningAsync: async (sessionId?: number | null) => {
        nativeState.stopCalls.push(sessionId);
      },
      cancelListeningAsync: async (sessionId?: number | null) => {
        nativeState.cancelCalls.push(sessionId);
      },
      addListener: <K extends keyof ListenerMap>(name: K, listener: ListenerMap[K] extends Set<infer L> ? L : never) => {
        (nativeState.listeners[name] as Set<typeof listener>).add(listener);
        return {
          remove: () => {
            (nativeState.listeners[name] as Set<typeof listener>).delete(listener);
          },
        };
      },
    };
  },
}));

class FakeWebSpeechRecognition {
  static instances: FakeWebSpeechRecognition[] = [];
  static autoStart = true;
  continuous = false;
  interimResults = false;
  lang = '';
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;
  onresult: ((event: { results: ArrayLike<{ 0?: { transcript?: string }; isFinal?: boolean }> }) => void) | null = null;
  started = false;
  stopped = false;
  aborted = false;

  constructor() {
    FakeWebSpeechRecognition.instances.push(this);
  }

  start() {
    this.started = true;
    if (FakeWebSpeechRecognition.autoStart) {
      this.onstart?.();
    }
  }

  stop() {
    this.stopped = true;
  }

  abort() {
    this.aborted = true;
  }
}

function createFakeBrowserGlobals() {
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  const doc = {
    visibilityState: 'visible' as 'visible' | 'hidden',
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of docListeners.get(type) ?? []) fn();
    },
  };
  const win = {
    addEventListener(type: string, fn: () => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
    emit(type: string) {
      for (const fn of winListeners.get(type) ?? []) fn();
    },
  };
  return { doc, win };
}

beforeEach(() => {
  vi.resetModules();
  hookRuntime.reset();
  appStateMock.reset();
  platformState.OS = 'web';
  nativeState.linked = false;
  nativeState.startCalls = [];
  nativeState.stopCalls = [];
  nativeState.cancelCalls = [];
  nativeState.onGetPermission = null;
  nativeState.onStartListening = null;
  for (const set of Object.values(nativeState.listeners)) set.clear();
  FakeWebSpeechRecognition.instances = [];
  FakeWebSpeechRecognition.autoStart = true;
});

afterEach(() => {
  hookRuntime.reset();
  appStateMock.reset();
  vi.useRealTimers();
  delete (globalThis as Record<string, unknown>).SpeechRecognition;
  delete (globalThis as Record<string, unknown>).document;
  delete (globalThis as Record<string, unknown>).window;
});

describe('mergeDictatedTranscript', () => {
  it('returns cleaned spoken text when field starts empty', async () => {
    const { mergeDictatedTranscript } = await import('../VoiceDock');
    expect(mergeDictatedTranscript('', '  2 rotis   and dal  ')).toBe('2 rotis and dal');
  });

  it('appends spoken text cleanly to an existing prefix', async () => {
    const { mergeDictatedTranscript } = await import('../VoiceDock');
    expect(mergeDictatedTranscript('2 rotis ', 'and   dal')).toBe('2 rotis and dal');
  });

  it('keeps the existing prefix when spoken text is blank', async () => {
    const { mergeDictatedTranscript } = await import('../VoiceDock');
    expect(mergeDictatedTranscript('oats', '   ')).toBe('oats');
  });
});

describe('oct-speech guarded bridge', () => {
  it('reports unavailable safely when native module is not linked', async () => {
    const {
      allocateSpeechSessionId,
      getNativeSpeechCapability,
      isNativeSpeechLinked,
    } = await import('../../../../../modules/oct-speech');
    expect(isNativeSpeechLinked()).toBe(false);
    expect(getNativeSpeechCapability()).toMatchObject({
      available: false,
      onDeviceAvailable: false,
      platform: 'web',
    });
    const first = allocateSpeechSessionId();
    const second = allocateSpeechSessionId();
    expect(second).toBeGreaterThan(first);
  });
});

describe('useVoiceDictation continuous sessions', () => {
  it('receives native events emitted before startListeningAsync resolves, stays active across segments, and settles stopping flush', async () => {
    platformState.OS = 'android';
    nativeState.linked = true;

    const { useVoiceDictation } = await import('../VoiceDock');
    const texts: string[] = [];
    const errors: string[] = [];

    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({
        onText: v => texts.push(v),
        onError: m => errors.push(m),
      });
    };

    let resolveStart!: (value: { sessionId: number }) => void;
    nativeState.onStartListening = options => {
      const sid = options?.sessionId ?? 99;
      for (const fn of nativeState.listeners.onSpeechState) fn({ state: 'listening', sessionId: sid });
      return new Promise(resolve => {
        resolveStart = resolve;
      });
    };

    const controller = useHarness();
    const startPromise = controller.start('Breakfast:');
    await new Promise(resolve => setImmediate(resolve));

    const assignedSessionId = nativeState.startCalls[0]?.sessionId;
    expect(typeof assignedSessionId).toBe('number');
    expect(assignedSessionId).toBeGreaterThan(0);
    expect(useHarness().status).toBe('listening');

    resolveStart({ sessionId: assignedSessionId! });
    expect(await startPromise).toBe(true);

    // Segment 1 partial & result: session stays listening.
    for (const fn of nativeState.listeners.onSpeechPartial) fn({ text: 'two eggs', sessionId: assignedSessionId! });
    for (const fn of nativeState.listeners.onSpeechResult) fn({ text: 'two eggs', sessionId: assignedSessionId! });
    expect(useHarness().status).toBe('listening');
    expect(texts.at(-1)).toBe('Breakfast: two eggs');

    // Segment 2 cumulative partial & result after natural pause.
    for (const fn of nativeState.listeners.onSpeechPartial) {
      fn({ text: 'two eggs and toast', sessionId: assignedSessionId! });
    }
    for (const fn of nativeState.listeners.onSpeechResult) {
      fn({ text: 'two eggs and toast', sessionId: assignedSessionId! });
    }
    expect(useHarness().status).toBe('listening');
    expect(texts.at(-1)).toBe('Breakfast: two eggs and toast');
    expect(errors).toEqual([]);

    // User taps Stop -> transitions to 'stopping' (active=false, stopping=true) until native emits 'ended'.
    useHarness().stop();
    expect(nativeState.stopCalls).toEqual([assignedSessionId]);
    expect(useHarness().status).toBe('stopping');
    expect(useHarness().active).toBe(false);
    expect(useHarness().stopping).toBe(true);

    let settled = false;
    const waitPromise = useHarness().waitUntilStopped().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    for (const fn of nativeState.listeners.onSpeechResult) {
      fn({ text: 'two eggs and toast with coffee', sessionId: assignedSessionId! });
    }
    expect(texts.at(-1)).toBe('Breakfast: two eggs and toast with coffee');

    for (const fn of nativeState.listeners.onSpeechState) fn({ state: 'ended', sessionId: assignedSessionId! });
    await waitPromise;
    expect(settled).toBe(true);
    expect(useHarness().status).toBe('idle');
    expect(useHarness().stopping).toBe(false);

    // Explicit unflushed-audio error during Stop (code -1) is surfaced instead of silently swallowed.
    nativeState.onStartListening = null;
    expect(await useHarness().start('')).toBe(true);
    const sid2 = nativeState.startCalls.at(-1)!.sessionId!;
    useHarness().stop();
    expect(useHarness().status).toBe('stopping');
    for (const fn of nativeState.listeners.onSpeechError) {
      fn({
        code: -1,
        message: 'Speech recognition was temporarily unavailable to finish transcribing.',
        recoverable: true,
        sessionId: sid2,
      });
    }
    expect(useHarness().status).toBe('idle');
    expect(errors).toEqual(['Speech recognition was temporarily unavailable to finish transcribing.']);
  });

  it('does not revive a native session that ended before startListeningAsync resolves and sends Stop at most once', async () => {
    platformState.OS = 'android';
    nativeState.linked = true;

    const { useVoiceDictation } = await import('../VoiceDock');
    const texts: string[] = [];

    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({ onText: v => texts.push(v) });
    };

    // Case 1: native emits 'ended' before startListeningAsync resolves.
    let resolveFirst!: (value: { sessionId: number }) => void;
    nativeState.onStartListening = options => {
      const sid = options?.sessionId ?? 1;
      for (const fn of nativeState.listeners.onSpeechState) fn({ state: 'ended', sessionId: sid });
      return new Promise(resolve => {
        resolveFirst = resolve;
      });
    };

    const firstPromise = useHarness().start('');
    await new Promise(resolve => setImmediate(resolve));
    const sid1 = nativeState.startCalls[0]!.sessionId!;
    resolveFirst({ sessionId: sid1 });
    expect(await firstPromise).toBe(false);

    for (const fn of nativeState.listeners.onSpeechPartial) fn({ text: 'stale text', sessionId: sid1 });
    expect(texts).toEqual([]);
    expect(useHarness().status).toBe('idle');

    // Case 2: user taps Stop before startListeningAsync resolves -> stopNativeSpeech called at most once.
    let resolveSecond!: (value: { sessionId: number }) => void;
    nativeState.onStartListening = () => new Promise(resolve => {
      resolveSecond = resolve;
    });

    const secondPromise = useHarness().start('');
    await new Promise(resolve => setImmediate(resolve));
    const sid2 = nativeState.startCalls[1]!.sessionId!;
    useHarness().stop();
    expect(nativeState.stopCalls).toEqual([sid2]);

    resolveSecond({ sessionId: sid2 });
    expect(await secondPromise).toBe(false);
    expect(nativeState.stopCalls).toEqual([sid2]);
  });

  it('aborts pending native startup on background but preserves iOS inactive permission prompts', async () => {
    platformState.OS = 'ios';
    nativeState.linked = true;

    const { useVoiceDictation } = await import('../VoiceDock');
    const errors: string[] = [];
    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({ onText: () => {}, onError: m => errors.push(m) });
    };

    // Case 1: iOS transitions to 'inactive' during system permission prompt -> must NOT cancel startup.
    let resolvePrompt!: (granted: boolean) => void;
    nativeState.onGetPermission = () => new Promise(resolve => {
      resolvePrompt = resolve;
    });

    const promptStart = useHarness().start('');
    expect(useHarness().status).toBe('starting');
    appStateMock.emit('inactive');
    resolvePrompt(true);
    expect(await promptStart).toBe(true);
    expect(nativeState.startCalls).toHaveLength(1);
    appStateMock.emit('active');
    useHarness().cancel();

    // Case 2: App enters 'background' before permission resolves -> cancels startup cleanly.
    let resolvePermission!: (granted: boolean) => void;
    nativeState.onGetPermission = () => new Promise(resolve => {
      resolvePermission = resolve;
    });

    const startPromise = useHarness().start('');
    expect(useHarness().status).toBe('starting');

    appStateMock.emit('background');
    resolvePermission(true);

    expect(await startPromise).toBe(false);
    expect(nativeState.startCalls).toHaveLength(1);
    expect(useHarness().status).toBe('idle');
    expect(errors).toEqual([]);
  });

  it('keeps web dictation alive across no-speech pauses, exposes starting during reconnect, preserves late post-Stop final phrases on immediate restart, and never revives retracted interim text', async () => {
    vi.useFakeTimers();
    platformState.OS = 'web';
    (globalThis as Record<string, unknown>).SpeechRecognition = FakeWebSpeechRecognition;

    const { useVoiceDictation } = await import('../VoiceDock');
    let latestText = '';
    const errors: string[] = [];

    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({
        onText: v => {
          latestText = v;
        },
        onError: m => errors.push(m),
      });
    };

    const started = await useHarness().start('');
    expect(started).toBe(true);
    const first = FakeWebSpeechRecognition.instances[0]!;
    expect(first.continuous).toBe(true);
    expect(first.interimResults).toBe(true);

    // Interim hypothesis retracted to empty snapshot must NOT resurrect on onend restart.
    first.onresult?.({ results: [{ 0: { transcript: 'umm' }, isFinal: false }] });
    expect(latestText).toBe('umm');
    first.onresult?.({ results: [] });
    expect(latestText).toBe('');

    // During restart backoff gap, status is 'starting' (not falsely 'listening') until onstart fires.
    vi.advanceTimersByTime(2000);
    first.onerror?.({ error: 'no-speech' });
    first.onend?.();
    expect(useHarness().status).toBe('starting');

    vi.advanceTimersByTime(200);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(2);
    expect(useHarness().status).toBe('listening');
    const second = FakeWebSpeechRecognition.instances[1]!;

    // Earlier phrase finalized, followed by interim phrase while user taps Stop.
    second.onresult?.({
      results: [
        { 0: { transcript: 'two eggs' }, isFinal: true },
        { 0: { transcript: 'with two' }, isFinal: false },
      ],
    });
    expect(latestText).toBe('two eggs with two');

    // User taps Stop, then IMMEDIATELY taps Mic again before onend arrives.
    useHarness().stop();
    expect(second.stopped).toBe(true);
    expect(useHarness().status).toBe('stopping');
    const restartPromise = useHarness().start(() => latestText);

    // Old recognizer is NOT aborted yet; it finishes delivering the final phrase before onend.
    expect(second.aborted).toBe(false);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(2);

    second.onresult?.({
      results: [
        { 0: { transcript: 'two eggs' }, isFinal: true },
        { 0: { transcript: 'with two slices of toast' }, isFinal: true },
      ],
    });
    expect(latestText).toBe('two eggs with two slices of toast');

    second.onend?.();
    expect(await restartPromise).toBe(true);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(3);

    // New session appends onto the flushed final phrase cleanly.
    const third = FakeWebSpeechRecognition.instances[2]!;
    third.onresult?.({ results: [{ 0: { transcript: 'and coffee' }, isFinal: true }] });
    expect(latestText).toBe('two eggs with two slices of toast and coffee');
    expect(errors).toEqual([]);
  });

  it('ignores late web onstart after Stop and restores idle if fallback aborts', async () => {
    vi.useFakeTimers();
    platformState.OS = 'web';
    FakeWebSpeechRecognition.autoStart = false;
    (globalThis as Record<string, unknown>).SpeechRecognition = FakeWebSpeechRecognition;

    const { useVoiceDictation } = await import('../VoiceDock');
    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({ onText: () => {} });
    };

    await useHarness().start('');
    const instance = FakeWebSpeechRecognition.instances[0]!;
    expect(useHarness().status).toBe('starting');

    // Stop before onstart fires, then browser delivers a queued onstart without ever firing onend.
    useHarness().stop();
    expect(useHarness().status).toBe('stopping');
    instance.onstart?.();
    expect(useHarness().status).toBe('stopping');

    vi.advanceTimersByTime(1500);
    expect(instance.aborted).toBe(true);
    expect(useHarness().status).toBe('idle');
    expect(useHarness().active).toBe(false);
  });

  it('cancels web dictation and queued restarts when the tab becomes hidden or pagehide fires', async () => {
    vi.useFakeTimers();
    platformState.OS = 'web';
    const { doc, win } = createFakeBrowserGlobals();
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = win;
    (globalThis as Record<string, unknown>).SpeechRecognition = FakeWebSpeechRecognition;

    const { useVoiceDictation } = await import('../VoiceDock');
    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({ onText: () => {} });
    };

    await useHarness().start('');
    const first = FakeWebSpeechRecognition.instances[0]!;
    vi.advanceTimersByTime(100);
    first.onend?.();
    doc.visibilityState = 'hidden';
    doc.emit('visibilitychange');
    vi.advanceTimersByTime(2000);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(1);
    expect(useHarness().status).toBe('idle');

    expect(await useHarness().start('')).toBe(false);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(1);

    doc.visibilityState = 'visible';
    expect(await useHarness().start('')).toBe(true);
    const second = FakeWebSpeechRecognition.instances[1]!;
    win.emit('pagehide');
    expect(second.aborted).toBe(true);
    expect(useHarness().status).toBe('idle');
  });

  it('retries transient web network errors with a bounded budget and recovers on speech', async () => {
    vi.useFakeTimers();
    platformState.OS = 'web';
    (globalThis as Record<string, unknown>).SpeechRecognition = FakeWebSpeechRecognition;

    const { useVoiceDictation } = await import('../VoiceDock');
    const errors: string[] = [];

    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({
        onText: () => {},
        onError: m => errors.push(m),
      });
    };

    await useHarness().start('');
    for (let i = 0; i < 2; i += 1) {
      const current = FakeWebSpeechRecognition.instances.at(-1)!;
      current.onerror?.({ error: 'network' });
      current.onend?.();
      vi.advanceTimersByTime(1000);
    }
    expect(useHarness().status).toBe('listening');
    expect(errors).toEqual([]);

    FakeWebSpeechRecognition.instances.at(-1)!.onresult?.({
      results: [{ 0: { transcript: 'oatmeal' }, isFinal: true }],
    });

    for (let i = 0; i < 4; i += 1) {
      const current = FakeWebSpeechRecognition.instances.at(-1)!;
      current.onerror?.({ error: 'network' });
      current.onend?.();
      vi.advanceTimersByTime(1500);
    }
    expect(useHarness().status).toBe('idle');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/connection/i);
  });

  it('backs off cleanly without auto-ending on repeated rapid empty web pauses until user taps stop', async () => {
    vi.useFakeTimers();
    platformState.OS = 'web';
    (globalThis as Record<string, unknown>).SpeechRecognition = FakeWebSpeechRecognition;

    const { useVoiceDictation } = await import('../VoiceDock');
    const errors: string[] = [];

    const useHarness = () => {
      hookRuntime.beginRender();
      return useVoiceDictation({
        onText: () => {},
        onError: m => errors.push(m),
      });
    };

    await useHarness().start('');
    for (let i = 0; i < 6; i += 1) {
      const current = FakeWebSpeechRecognition.instances.at(-1)!;
      vi.advanceTimersByTime(100);
      current.onend?.();
      vi.advanceTimersByTime(1000);
    }

    expect(useHarness().status).toBe('listening');
    expect(errors).toEqual([]);

    useHarness().stop();
    const stoppingInstance = FakeWebSpeechRecognition.instances.at(-1)!;
    vi.advanceTimersByTime(1500);
    expect(stoppingInstance.aborted).toBe(true);
    expect(useHarness().status).toBe('idle');
  });
});
