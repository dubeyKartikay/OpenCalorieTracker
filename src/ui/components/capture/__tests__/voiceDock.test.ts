import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SpeechErrorEvent,
  SpeechStartOptions,
  SpeechStateEvent,
  SpeechTextEvent,
  SpeechVolumeEvent,
} from '../../../../../modules/oct-speech';

const platformState = vi.hoisted(() => ({ OS: 'web' as 'web' | 'android' | 'ios' }));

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
  onStartListening: null as null | ((options?: SpeechStartOptions) => Promise<{ sessionId: number }>),
}));

/** Minimal synchronous React hook harness for testing useVoiceDictation in Node. */
const hookRuntime = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: { current: unknown }[] = [];
  const cleanups: (() => void)[] = [];
  const effectRan: boolean[] = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;

  return {
    reset() {
      for (const fn of cleanups) fn();
      states.length = 0;
      refs.length = 0;
      cleanups.length = 0;
      effectRan.length = 0;
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
    },
    beginRender() {
      stateIdx = 0;
      refIdx = 0;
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
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectIdx++;
      const runOnce = Array.isArray(deps) && deps.length === 0;
      if (runOnce && effectRan[idx]) return;
      effectRan[idx] = true;
      const cleanup = fn();
      if (typeof cleanup === 'function') {
        cleanups.push(cleanup);
      }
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
      getPermissionAsync: async () => true,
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
    this.onstart?.();
  }

  stop() {
    this.stopped = true;
    this.onend?.();
  }

  abort() {
    this.aborted = true;
  }
}

beforeEach(() => {
  vi.resetModules();
  hookRuntime.reset();
  platformState.OS = 'web';
  nativeState.linked = false;
  nativeState.startCalls = [];
  nativeState.stopCalls = [];
  nativeState.cancelCalls = [];
  nativeState.onStartListening = null;
  for (const set of Object.values(nativeState.listeners)) set.clear();
  FakeWebSpeechRecognition.instances = [];
});

afterEach(() => {
  hookRuntime.reset();
  vi.useRealTimers();
  delete (globalThis as Record<string, unknown>).SpeechRecognition;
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
  it('receives native events emitted before startListeningAsync resolves and stays active across segments', async () => {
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
      // Emit native listening event BEFORE the promise resolves (mirrors iOS/Android bridge ordering).
      for (const fn of nativeState.listeners.onSpeechState) fn({ state: 'listening', sessionId: sid });
      return new Promise(resolve => {
        resolveStart = resolve;
      });
    };

    const controller = useHarness();
    const startPromise = controller.start('Breakfast:');
    // Flush async permission check microtasks so startListeningAsync is invoked.
    await new Promise(resolve => setImmediate(resolve));

    const assignedSessionId = nativeState.startCalls[0]?.sessionId;
    expect(typeof assignedSessionId).toBe('number');
    expect(assignedSessionId).toBeGreaterThan(0);

    // State should already have transitioned to 'listening' before startPromise resolved.
    expect(useHarness().status).toBe('listening');

    resolveStart({ sessionId: assignedSessionId! });
    expect(await startPromise).toBe(true);

    // Segment 1 partial & result: session stays listening (does not stop on its own).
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

    // User taps Stop -> calls stopListeningAsync and becomes idle cleanly.
    useHarness().stop();
    expect(nativeState.stopCalls).toEqual([assignedSessionId]);
    expect(useHarness().status).toBe('idle');

    for (const fn of nativeState.listeners.onSpeechState) fn({ state: 'ended', sessionId: assignedSessionId! });
    expect(useHarness().status).toBe('idle');
  });

  it('keeps web dictation alive across no-speech pauses and spontaneous onend restarts', async () => {
    vi.useFakeTimers();
    platformState.OS = 'web';
    (globalThis as Record<string, unknown>).SpeechRecognition = FakeWebSpeechRecognition;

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

    const started = await useHarness().start('');
    expect(started).toBe(true);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(1);
    const first = FakeWebSpeechRecognition.instances[0]!;
    expect(first.continuous).toBe(true);
    expect(first.interimResults).toBe(true);
    expect(useHarness().status).toBe('listening');

    // Speak first phrase.
    first.onresult?.({ results: [{ 0: { transcript: 'two eggs' }, isFinal: true }] });
    expect(texts.at(-1)).toBe('two eggs');

    // Browser fires no-speech + onend during a thinking pause.
    vi.advanceTimersByTime(3000);
    first.onerror?.({ error: 'no-speech' });
    first.onend?.();
    expect(errors).toEqual([]);
    expect(useHarness().status).toBe('listening');

    // Auto-restarts a fresh recognizer segment seamlessly.
    vi.advanceTimersByTime(200);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(2);
    const second = FakeWebSpeechRecognition.instances[1]!;

    // Next spoken phrase appends cleanly onto committed text.
    second.onresult?.({ results: [{ 0: { transcript: 'and sourdough toast' }, isFinal: true }] });
    expect(texts.at(-1)).toBe('two eggs and sourdough toast');

    // User clicks Stop -> does NOT auto-restart.
    useHarness().stop();
    vi.advanceTimersByTime(1000);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(2);
    expect(useHarness().status).toBe('idle');
    expect(errors).toEqual([]);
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

    // Still listening with no spurious auto-end error until user stops explicitly.
    expect(useHarness().status).toBe('listening');
    expect(errors).toEqual([]);

    useHarness().stop();
    const countAfterStop = FakeWebSpeechRecognition.instances.length;
    vi.advanceTimersByTime(2000);
    expect(FakeWebSpeechRecognition.instances).toHaveLength(countAfterStop);
    expect(useHarness().status).toBe('idle');
  });
});
