import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Keyboard, Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import {
  allocateSpeechSessionId,
  cancelNativeSpeech,
  getNativeSpeechCapability,
  getNativeSpeechPermission,
  isNativeSpeechLinked,
  requestNativeSpeechPermission,
  startNativeSpeech,
  stopNativeSpeech,
  subscribeNativeSpeech,
} from '../../../../modules/oct-speech';
import { hapticLight, hapticSelection } from '../../haptics';
import { colors, SCREEN_GUTTER } from '../../tokens';

const BAR_COUNT = 24;
const DOCK_HEIGHT = 212;

/** Exact Doop SysKeyboard (.kb-wf i) 24-bar height weights. */
const BAR_WEIGHTS: readonly number[] = Array.from({ length: BAR_COUNT }, (_, index) => {
  const n = index + 1;
  let weight = 0.22;
  if (n % 3 === 0) weight = 0.64;
  if (n % 4 === 0) weight = 0.92;
  if (n % 5 === 0) weight = 0.36;
  if (n % 7 === 0) weight = 0.74;
  return weight;
});

/** Cleanly joins dictated speech onto any existing text in the focused field. */
export function mergeDictatedTranscript(prefix: string, spoken: string): string {
  const base = prefix.trim();
  const addition = spoken.trim().replace(/\s+/g, ' ');
  if (!addition) return base;
  if (!base) return addition;
  return `${base} ${addition}`;
}

interface WebSpeechRecognitionEvent {
  results: ArrayLike<{ 0?: { transcript?: string }; isFinal?: boolean }>;
}

interface WebSpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onresult: ((event: WebSpeechRecognitionEvent) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type WebSpeechRecognitionCtor = new () => WebSpeechRecognitionInstance;

const MAX_WEB_NETWORK_RETRIES = 3;
const WEB_STOP_ABORT_FALLBACK_MS = 1200;

function isWebPageHidden(): boolean {
  if (Platform.OS !== 'web') return false;
  const doc = (globalThis as unknown as { document?: { visibilityState?: string } }).document;
  return doc?.visibilityState === 'hidden';
}

function isNativeAppForeground(): boolean {
  if (Platform.OS === 'web') return true;
  // iOS emits 'inactive' during system permission prompts; only 'background' means backgrounded.
  return AppState?.currentState !== 'background';
}

function getWebSpeechRecognitionCtor(): WebSpeechRecognitionCtor | null {
  if (Platform.OS !== 'web') return null;
  const g = globalThis as unknown as {
    SpeechRecognition?: WebSpeechRecognitionCtor;
    webkitSpeechRecognition?: WebSpeechRecognitionCtor;
  };
  return g.SpeechRecognition ?? g.webkitSpeechRecognition ?? null;
}

export interface UseVoiceDictationOptions {
  onText: (value: string) => void;
  onError?: (message: string) => void;
}

export interface VoiceDictationController {
  status: 'idle' | 'starting' | 'listening' | 'stopping';
  active: boolean;
  stopping: boolean;
  level: number;
  start: (initialText?: string | (() => string)) => Promise<boolean>;
  stop: () => void;
  cancel: () => void;
  waitUntilStopped: () => Promise<void>;
}

export function useVoiceDictation({ onText, onError }: UseVoiceDictationOptions): VoiceDictationController {
  const [status, setStatus] = useState<'idle' | 'starting' | 'listening' | 'stopping'>('idle');
  const [level, setLevel] = useState(0);
  const onTextRef = useRef(onText);
  const onErrorRef = useRef(onError);
  const prefixRef = useRef('');
  const attemptIdRef = useRef(0);
  const startQueueRef = useRef(0);
  const sessionIdRef = useRef(0);
  const stoppingAttemptRef = useRef<number | null>(null);
  const endedAttemptRef = useRef(0);
  const stopSentSessionRef = useRef(0);
  const stopSettledRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  const webRecognitionRef = useRef<WebSpeechRecognitionInstance | null>(null);
  const webRestartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webStopFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webFinalTranscriptRef = useRef('');
  const webInterimTranscriptRef = useRef('');
  const webSegmentStartedAtRef = useRef(0);
  const webHadSpeechRef = useRef(false);
  const webRapidEmptyRef = useRef(0);
  const webNetworkErrorsRef = useRef(0);
  const webPendingRetryDelayRef = useRef<number | null>(null);
  const webFatalErrorRef = useRef(false);

  const beginStoppingFlush = useCallback(() => {
    if (stopSettledRef.current) return;
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
      resolve = r;
    });
    stopSettledRef.current = { promise, resolve };
  }, []);

  const finishStoppingFlush = useCallback(() => {
    const current = stopSettledRef.current;
    if (!current) return;
    stopSettledRef.current = null;
    current.resolve();
  }, []);

  const waitUntilStopped = useCallback(async () => {
    const current = stopSettledRef.current;
    if (current) {
      await current.promise;
    }
  }, []);

  const clearWebRestartTimer = useCallback(() => {
    if (webRestartTimerRef.current !== null) {
      clearTimeout(webRestartTimerRef.current);
      webRestartTimerRef.current = null;
    }
  }, []);

  const clearWebStopFallbackTimer = useCallback(() => {
    if (webStopFallbackTimerRef.current !== null) {
      clearTimeout(webStopFallbackTimerRef.current);
      webStopFallbackTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    onTextRef.current = onText;
    onErrorRef.current = onError;
  }, [onError, onText]);

  useEffect(() => {
    if (!isNativeSpeechLinked()) return;
    return subscribeNativeSpeech({
      onState: event => {
        if (event.sessionId !== sessionIdRef.current) return;
        const isStopping = stoppingAttemptRef.current === attemptIdRef.current;
        if (event.state === 'ended') {
          endedAttemptRef.current = attemptIdRef.current;
          sessionIdRef.current = 0;
          stoppingAttemptRef.current = null;
          setStatus('idle');
          setLevel(0);
          finishStoppingFlush();
        } else if (!isStopping) {
          setStatus(event.state);
        }
      },
      onVolume: event => {
        if (event.sessionId !== sessionIdRef.current || stoppingAttemptRef.current === attemptIdRef.current) return;
        setLevel(Math.max(0, Math.min(1, event.level)));
      },
      onPartial: event => {
        if (event.sessionId !== sessionIdRef.current || stoppingAttemptRef.current === attemptIdRef.current) return;
        onTextRef.current(mergeDictatedTranscript(prefixRef.current, event.text));
      },
      onResult: event => {
        if (event.sessionId !== sessionIdRef.current) return;
        onTextRef.current(mergeDictatedTranscript(prefixRef.current, event.text));
      },
      onError: event => {
        if (event.sessionId !== sessionIdRef.current) return;
        const wasStopping = stoppingAttemptRef.current === attemptIdRef.current;
        endedAttemptRef.current = attemptIdRef.current;
        stoppingAttemptRef.current = null;
        sessionIdRef.current = 0;
        setStatus('idle');
        setLevel(0);
        finishStoppingFlush();
        if (event.message && (!wasStopping || event.code === -1)) {
          onErrorRef.current?.(event.message);
        }
      },
    });
  }, [finishStoppingFlush]);

  const cancel = useCallback(() => {
    const activeSession = sessionIdRef.current;
    startQueueRef.current += 1;
    attemptIdRef.current += 1;
    sessionIdRef.current = 0;
    stoppingAttemptRef.current = null;
    clearWebRestartTimer();
    clearWebStopFallbackTimer();
    webFinalTranscriptRef.current = '';
    webInterimTranscriptRef.current = '';
    webPendingRetryDelayRef.current = null;
    setStatus('idle');
    setLevel(0);
    if (webRecognitionRef.current) {
      const prior = webRecognitionRef.current;
      webRecognitionRef.current = null;
      prior.onstart = null;
      prior.onend = null;
      prior.onerror = null;
      prior.onresult = null;
      try {
        prior.abort();
      } catch {
        // Ignore browser abort errors.
      }
    }
    if (isNativeSpeechLinked() && activeSession > 0) {
      void cancelNativeSpeech(activeSession);
    }
    finishStoppingFlush();
  }, [clearWebRestartTimer, clearWebStopFallbackTimer, finishStoppingFlush]);

  const stop = useCallback(() => {
    const activeAttempt = attemptIdRef.current;
    const activeSession = sessionIdRef.current;
    startQueueRef.current += 1;
    stoppingAttemptRef.current = activeAttempt;
    clearWebRestartTimer();
    webPendingRetryDelayRef.current = null;
    setLevel(0);
    if (webRecognitionRef.current) {
      const activeRecognition = webRecognitionRef.current;
      beginStoppingFlush();
      setStatus('stopping');
      clearWebStopFallbackTimer();
      webStopFallbackTimerRef.current = setTimeout(() => {
        webStopFallbackTimerRef.current = null;
        if (webRecognitionRef.current !== activeRecognition) return;
        webRecognitionRef.current = null;
        activeRecognition.onstart = null;
        activeRecognition.onend = null;
        activeRecognition.onerror = null;
        activeRecognition.onresult = null;
        if (stoppingAttemptRef.current === activeAttempt) {
          stoppingAttemptRef.current = null;
        }
        setStatus('idle');
        setLevel(0);
        try {
          activeRecognition.abort();
        } catch {
          // Ignore browser abort errors.
        }
        finishStoppingFlush();
      }, WEB_STOP_ABORT_FALLBACK_MS);
      try {
        activeRecognition.stop();
      } catch {
        clearWebStopFallbackTimer();
        if (webRecognitionRef.current === activeRecognition) webRecognitionRef.current = null;
        if (stoppingAttemptRef.current === activeAttempt) stoppingAttemptRef.current = null;
        setStatus('idle');
        finishStoppingFlush();
      }
      return;
    }
    if (isNativeSpeechLinked()) {
      if (activeSession === 0) {
        // Permission or startup still pending — invalidate attempt so start() cancels only its own sessionId on resolve.
        attemptIdRef.current += 1;
        stoppingAttemptRef.current = null;
        setStatus('idle');
        finishStoppingFlush();
      } else {
        beginStoppingFlush();
        setStatus('stopping');
        if (stopSentSessionRef.current !== activeSession) {
          stopSentSessionRef.current = activeSession;
          void stopNativeSpeech(activeSession);
        }
      }
      return;
    }
    stoppingAttemptRef.current = null;
    setStatus('idle');
    finishStoppingFlush();
  }, [beginStoppingFlush, clearWebRestartTimer, clearWebStopFallbackTimer, finishStoppingFlush]);

  useEffect(() => cancel, [cancel]);

  useEffect(() => {
    if (Platform.OS === 'web') {
      const g = globalThis as unknown as {
        document?: {
          visibilityState?: string;
          addEventListener?: (type: string, listener: () => void) => void;
          removeEventListener?: (type: string, listener: () => void) => void;
        };
        window?: {
          addEventListener?: (type: string, listener: () => void) => void;
          removeEventListener?: (type: string, listener: () => void) => void;
        };
      };
      const onVisibilityChange = () => {
        if (g.document?.visibilityState === 'hidden') {
          cancel();
        }
      };
      const onPageHide = () => {
        cancel();
      };
      g.document?.addEventListener?.('visibilitychange', onVisibilityChange);
      g.window?.addEventListener?.('pagehide', onPageHide);
      return () => {
        g.document?.removeEventListener?.('visibilitychange', onVisibilityChange);
        g.window?.removeEventListener?.('pagehide', onPageHide);
      };
    }
    const sub = AppState?.addEventListener?.('change', nextState => {
      if (nextState === 'background') {
        cancel();
      }
    });
    return () => sub?.remove?.();
  }, [cancel]);

  const start = useCallback(async (initialText: string | (() => string) = ''): Promise<boolean> => {
    Keyboard.dismiss();
    const ticket = ++startQueueRef.current;
    if (stopSettledRef.current) {
      // Let an in-flight Stop finish flushing the final phrase before starting a new session.
      await stopSettledRef.current.promise;
      if (startQueueRef.current !== ticket) return false;
    }

    clearWebRestartTimer();
    clearWebStopFallbackTimer();
    const myAttempt = ++attemptIdRef.current;
    sessionIdRef.current = 0;
    stoppingAttemptRef.current = null;
    prefixRef.current = typeof initialText === 'function' ? initialText() : initialText;
    webFinalTranscriptRef.current = '';
    webInterimTranscriptRef.current = '';
    webRapidEmptyRef.current = 0;
    webNetworkErrorsRef.current = 0;
    webPendingRetryDelayRef.current = null;
    webFatalErrorRef.current = false;

    if (Platform.OS === 'web') {
      const Ctor = getWebSpeechRecognitionCtor();
      if (!Ctor) {
        onErrorRef.current?.('Voice dictation is not supported in this browser.');
        return false;
      }
      const launchWebSegment = (isInitial: boolean): boolean => {
        if (isWebPageHidden()) {
          if (attemptIdRef.current === myAttempt) {
            setStatus('idle');
            setLevel(0);
          }
          return false;
        }
        if (webRecognitionRef.current) {
          const prior = webRecognitionRef.current;
          webRecognitionRef.current = null;
          prior.onstart = null;
          prior.onend = null;
          prior.onerror = null;
          prior.onresult = null;
          try {
            prior.abort();
          } catch {
            // Ignore prior session cleanup errors.
          }
        }
        const recognition = new Ctor();
        recognition.continuous = true;
        recognition.interimResults = true;
        webFinalTranscriptRef.current = '';
        webInterimTranscriptRef.current = '';
        webHadSpeechRef.current = false;
        webPendingRetryDelayRef.current = null;
        webFatalErrorRef.current = false;
        webSegmentStartedAtRef.current = Date.now();

        recognition.onstart = () => {
          if (
            attemptIdRef.current !== myAttempt
            || stoppingAttemptRef.current === myAttempt
            || webRecognitionRef.current !== recognition
          ) {
            return;
          }
          webSegmentStartedAtRef.current = Date.now();
          setStatus('listening');
        };
        recognition.onend = () => {
          if (webRecognitionRef.current === recognition) webRecognitionRef.current = null;
          clearWebStopFallbackTimer();
          if (attemptIdRef.current !== myAttempt) return;
          const wasStopping = stoppingAttemptRef.current === myAttempt;
          const segmentCommitted = mergeDictatedTranscript(
            webFinalTranscriptRef.current,
            webInterimTranscriptRef.current,
          );
          webFinalTranscriptRef.current = '';
          webInterimTranscriptRef.current = '';
          if (wasStopping || webFatalErrorRef.current || isWebPageHidden()) {
            stoppingAttemptRef.current = null;
            setStatus('idle');
            setLevel(0);
            finishStoppingFlush();
            return;
          }
          if (segmentCommitted) {
            prefixRef.current = mergeDictatedTranscript(prefixRef.current, segmentCommitted);
          }
          const networkDelay = webPendingRetryDelayRef.current;
          webPendingRetryDelayRef.current = null;
          let delay: number;
          if (networkDelay !== null) {
            delay = networkDelay;
          } else {
            const elapsed = Date.now() - webSegmentStartedAtRef.current;
            const rapidEmpty = !webHadSpeechRef.current && elapsed < 600;
            webRapidEmptyRef.current = rapidEmpty ? webRapidEmptyRef.current + 1 : 0;
            delay = !rapidEmpty
              ? 120
              : webRapidEmptyRef.current === 1
                ? 250
                : webRapidEmptyRef.current === 2
                  ? 500
                  : 1000;
          }
          // Expose the brief non-capturing reconnect window until onstart fires again.
          setStatus('starting');
          setLevel(0);
          clearWebRestartTimer();
          webRestartTimerRef.current = setTimeout(() => {
            webRestartTimerRef.current = null;
            if (attemptIdRef.current !== myAttempt || stoppingAttemptRef.current === myAttempt) return;
            if (isWebPageHidden()) {
              setStatus('idle');
              setLevel(0);
              return;
            }
            if (!launchWebSegment(false)) {
              setStatus('idle');
              setLevel(0);
            }
          }, delay);
        };
        recognition.onerror = event => {
          if (attemptIdRef.current !== myAttempt) return;
          const wasStopping = stoppingAttemptRef.current === myAttempt;
          if (wasStopping) return;
          // Natural pauses emit 'no-speech'; keep dictating via onend restart.
          if (event.error === 'no-speech') return;
          if (event.error === 'network') {
            webNetworkErrorsRef.current += 1;
            if (webNetworkErrorsRef.current <= MAX_WEB_NETWORK_RETRIES) {
              webPendingRetryDelayRef.current = webNetworkErrorsRef.current === 1
                ? 300
                : webNetworkErrorsRef.current === 2
                  ? 600
                  : 1000;
              return;
            }
          }
          webFatalErrorRef.current = true;
          if (webRecognitionRef.current === recognition) webRecognitionRef.current = null;
          clearWebStopFallbackTimer();
          stoppingAttemptRef.current = null;
          setStatus('idle');
          setLevel(0);
          finishStoppingFlush();
          if (event.error !== 'aborted') {
            onErrorRef.current?.(
              event.error === 'not-allowed' || event.error === 'service-not-allowed'
                ? 'Microphone permission is required for voice dictation.'
                : event.error === 'network'
                  ? 'Speech service could not be reached. Check your connection and try again.'
                  : 'Voice dictation could not hear speech. Tap the mic to try again.',
            );
          }
        };
        recognition.onresult = event => {
          if (attemptIdRef.current !== myAttempt) return;
          const isStopping = stoppingAttemptRef.current === myAttempt;
          const finalParts: string[] = [];
          const interimParts: string[] = [];
          for (let i = 0; i < event.results.length; i += 1) {
            const item = event.results[i];
            const transcript = item?.[0]?.transcript;
            if (!transcript) continue;
            if (item?.isFinal) finalParts.push(transcript);
            else interimParts.push(transcript);
          }
          const finalText = finalParts.join(' ').trim();
          const interimText = interimParts.join(' ').trim();
          // Always overwrite both caches (including empty snapshots) so retracted interim text never revives.
          webFinalTranscriptRef.current = finalText;
          webInterimTranscriptRef.current = interimText;
          const spoken = mergeDictatedTranscript(finalText, interimText);
          if (spoken) {
            webHadSpeechRef.current = true;
            webRapidEmptyRef.current = 0;
            webNetworkErrorsRef.current = 0;
          }
          onTextRef.current(mergeDictatedTranscript(prefixRef.current, spoken));
          if (!isStopping) {
            setLevel(spoken ? 0.65 : 0);
          }
        };
        webRecognitionRef.current = recognition;
        if (isInitial) setStatus('starting');
        try {
          recognition.start();
          return true;
        } catch {
          if (webRecognitionRef.current === recognition) webRecognitionRef.current = null;
          if (attemptIdRef.current === myAttempt) {
            setStatus('idle');
            setLevel(0);
          }
          onErrorRef.current?.('Could not start browser voice dictation.');
          return false;
        }
      };
      return launchWebSegment(true);
    }

    if (!isNativeAppForeground()) {
      return false;
    }

    if (!isNativeSpeechLinked()) {
      onErrorRef.current?.('Native voice dictation requires the installed app build.');
      return false;
    }

    const capability = getNativeSpeechCapability();
    if (!capability.available) {
      onErrorRef.current?.(capability.reason ?? 'No speech recognition service is available on this device.');
      return false;
    }

    // Mark active synchronously before awaiting permissions so newly mounted
    // composers know voice mode is starting and do not auto-focus the soft keyboard.
    setStatus('starting');
    setLevel(0);

    try {
      let granted = await getNativeSpeechPermission();
      if (attemptIdRef.current !== myAttempt) return false;
      if (!granted) {
        granted = await requestNativeSpeechPermission();
        if (attemptIdRef.current !== myAttempt) return false;
      }
      if (!isNativeAppForeground()) {
        setStatus('idle');
        setLevel(0);
        return false;
      }
      if (!granted) {
        setStatus('idle');
        onErrorRef.current?.('Microphone permission is required for voice dictation.');
        return false;
      }

      Keyboard.dismiss();
      const clientSessionId = allocateSpeechSessionId();
      sessionIdRef.current = clientSessionId;
      const sessionId = await startNativeSpeech({ sessionId: clientSessionId });
      if (attemptIdRef.current !== myAttempt || !isNativeAppForeground()) {
        if (sessionIdRef.current === clientSessionId) sessionIdRef.current = 0;
        if (endedAttemptRef.current !== myAttempt) {
          void cancelNativeSpeech(sessionId);
        }
        if (attemptIdRef.current === myAttempt) {
          setStatus('idle');
          setLevel(0);
        }
        return false;
      }
      if (endedAttemptRef.current === myAttempt) {
        // Session already terminated via native 'ended' or 'error' before startNativeSpeech resolved.
        return false;
      }
      sessionIdRef.current = sessionId;
      if (stoppingAttemptRef.current === myAttempt) {
        if (stopSentSessionRef.current !== sessionId) {
          stopSentSessionRef.current = sessionId;
          void stopNativeSpeech(sessionId);
        }
        return false;
      }
      return true;
    } catch (error) {
      if (attemptIdRef.current === myAttempt) {
        endedAttemptRef.current = myAttempt;
        sessionIdRef.current = 0;
        stoppingAttemptRef.current = null;
        setStatus('idle');
        setLevel(0);
        finishStoppingFlush();
        if (isNativeAppForeground()) {
          onErrorRef.current?.(error instanceof Error ? error.message : 'Could not start voice dictation.');
        }
      }
      return false;
    }
  }, [clearWebRestartTimer, clearWebStopFallbackTimer, finishStoppingFlush]);

  return {
    status,
    active: status === 'starting' || status === 'listening',
    stopping: status === 'stopping',
    level,
    start,
    stop,
    cancel,
    waitUntilStopped,
  };
}

interface WaveformBarProps {
  index: number;
  weight: number;
  phase: SharedValue<number>;
  smoothLevel: SharedValue<number>;
  listeningProgress: SharedValue<number>;
  openProgress: SharedValue<number>;
  reducedMotion: boolean;
}

/** Single UI-thread animated bar that blooms outward from center on open and collapses cleanly on close. */
function WaveformBar({ index, weight, phase, smoothLevel, listeningProgress, openProgress, reducedMotion }: WaveformBarProps) {
  const centerDist = Math.abs(index - (BAR_COUNT - 1) / 2) / ((BAR_COUNT - 1) / 2); // 0 at center, 1 at edges
  const gaussian = Math.exp(-centerDist * centerDist * 1.45);

  const barStyle = useAnimatedStyle(() => {
    // Center bars bloom first on open and linger slightly on close for a liquid ribbon effect.
    const staggerStart = centerDist * 0.34;
    const bloom = interpolate(
      openProgress.value,
      [staggerStart, Math.min(1, staggerStart + 0.66)],
      [0, 1],
      Extrapolation.CLAMP,
    );
    const ready = listeningProgress.value;

    if (reducedMotion) {
      return {
        opacity: (0.4 + 0.5 * ready) * bloom,
        transform: [{ scaleY: Math.max(0.08, weight * (0.35 + 0.65 * ready) * bloom) }],
      };
    }

    const t = phase.value;
    const waveA = 0.5 + 0.5 * Math.sin(t * 2.4 + index * 0.52);
    const waveB = 0.5 + 0.5 * Math.sin(t * 3.7 - index * 0.37 + 1.1);
    const harmonic = waveA * 0.65 + waveB * 0.35;

    const live = smoothLevel.value * ready;
    const idleHeight = 0.16 + weight * (0.42 + 0.26 * harmonic);
    const standbyHeight = 0.14 + weight * 0.22;
    const liveBoost = live * (0.34 + 0.62 * gaussian) * (0.58 + 0.42 * harmonic);
    const baseHeight = standbyHeight + (idleHeight - standbyHeight) * ready;
    const targetScale = Math.max(0.14, Math.min(1, baseHeight + liveBoost));

    return {
      opacity: interpolate(bloom, [0, 0.4, 1], [0, 0.45 + 0.2 * ready, (0.42 + 0.42 * ready) + live * 0.16], Extrapolation.CLAMP),
      transform: [{ scaleY: Math.max(0.06, targetScale * bloom) }],
    };
  });

  return <Animated.View style={[styles.bar, barStyle]} />;
}

export interface VoiceMicRingProps {
  /** Whether voice dictation is currently active on this button. */
  active: boolean;
  /** Button width/height in dp (e.g. 40 on Today, 32 on Library). */
  size: number;
  /** Button corner radius in dp (e.g. 20 on Today, 10 on Library). */
  borderRadius: number;
}

/** Dual concentric sonar rings pulsing softly around an active mic button. */
export function VoiceMicRing({ active, size, borderRadius }: VoiceMicRingProps) {
  const reducedMotion = useReducedMotion();
  const ringA = useSharedValue(0);
  const ringB = useSharedValue(0);

  useEffect(() => {
    if (active && !reducedMotion) {
      ringA.set(0);
      ringB.set(0);
      ringA.set(withRepeat(withTiming(1, { duration: 1500, easing: Easing.out(Easing.cubic) }), -1, false));
      ringB.set(withDelay(750, withRepeat(withTiming(1, { duration: 1500, easing: Easing.out(Easing.cubic) }), -1, false)));
    } else {
      cancelAnimation(ringA);
      cancelAnimation(ringB);
      ringA.set(withTiming(0, { duration: 180 }));
      ringB.set(withTiming(0, { duration: 180 }));
    }
    return () => {
      cancelAnimation(ringA);
      cancelAnimation(ringB);
    };
  }, [active, reducedMotion, ringA, ringB]);

  const styleA = useAnimatedStyle(() => ({
    opacity: active && !reducedMotion ? interpolate(ringA.value, [0, 0.15, 1], [0, 0.55, 0], Extrapolation.CLAMP) : 0,
    transform: [{ scale: interpolate(ringA.value, [0, 1], [1, 1.56], Extrapolation.CLAMP) }],
  }));

  const styleB = useAnimatedStyle(() => ({
    opacity: active && !reducedMotion ? interpolate(ringB.value, [0, 0.15, 1], [0, 0.45, 0], Extrapolation.CLAMP) : 0,
    transform: [{ scale: interpolate(ringB.value, [0, 1], [1, 1.56], Extrapolation.CLAMP) }],
  }));

  return (
    <>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.micSonar,
          { width: size, height: size, borderRadius },
          styleA,
        ]}
      />
      <Animated.View
        pointerEvents="none"
        style={[
          styles.micSonar,
          { width: size, height: size, borderRadius },
          styleB,
        ]}
      />
    </>
  );
}

export interface VoiceDockProps {
  /** Controls smooth animated open & close transitions. */
  visible: boolean;
  /** True when the microphone is actively capturing; false while starting/reconnecting. */
  listening?: boolean;
  /** Normalized live microphone volume in [0, 1]. */
  level: number;
  /** Called when the user taps the red Stop button. */
  onStop: () => void;
  /** Optional negative horizontal margin to bleed flush edge-to-edge inside padded footers. */
  flushMarginHorizontal?: number;
  /** Optional negative bottom margin to sit flush against the tab bar inside padded footers. */
  flushMarginBottom?: number;
}

/**
 * Exact Doop SysKeyboard (data-mode="listening") 24-bar reactive waveform pill + Stop button,
 * with choreographed Reanimated UI-thread open/close and center-bloom bar animations.
 */
export function VoiceDock({
  visible,
  listening = true,
  level,
  onStop,
  flushMarginHorizontal = -SCREEN_GUTTER,
  flushMarginBottom = -8,
}: VoiceDockProps) {
  const reducedMotion = useReducedMotion();
  const [rendered, setRendered] = useState(visible);
  const [prevVisible, setPrevVisible] = useState(visible);
  if (visible !== prevVisible) {
    setPrevVisible(visible);
    if (visible && !rendered) setRendered(true);
  }
  const openProgress = useSharedValue(visible ? 1 : 0);
  const stopProgress = useSharedValue(visible ? 1 : 0);
  const stopPressScale = useSharedValue(1);
  const smoothLevel = useSharedValue(0);
  const listeningProgress = useSharedValue(listening ? 1 : 0);
  const phase = useSharedValue(0);
  const prevVisibleRef = useRef(visible);

  useEffect(() => {
    const target = listening ? 1 : 0;
    if (reducedMotion) {
      listeningProgress.set(target);
    } else {
      listeningProgress.set(withTiming(target, { duration: 140, easing: Easing.out(Easing.cubic) }));
    }
  }, [listening, listeningProgress, reducedMotion]);

  // Smooth VU-meter damping: fast attack on speech, organic decay on silence.
  useEffect(() => {
    const clamped = Math.max(0, Math.min(1, level));
    const rising = clamped > smoothLevel.value;
    smoothLevel.set(
      withTiming(clamped, {
        duration: rising ? 65 : 170,
        easing: rising ? Easing.out(Easing.quad) : Easing.out(Easing.cubic),
      }),
    );
  }, [level, smoothLevel]);

  // Choreographed open & close transitions.
  useEffect(() => {
    const changed = prevVisibleRef.current !== visible;
    prevVisibleRef.current = visible;

    if (visible) {
      if (changed) {
        hapticLight();
      }
      if (reducedMotion) {
        openProgress.set(1);
        stopProgress.set(1);
      } else {
        openProgress.set(withSpring(1, { damping: 22, stiffness: 260, mass: 0.85 }));
        stopProgress.set(withDelay(55, withSpring(1, { damping: 18, stiffness: 280, mass: 0.8 })));
        phase.set(0);
        phase.set(withRepeat(withTiming(Math.PI * 200, { duration: 180_000, easing: Easing.linear }), -1, false));
      }
    } else if (rendered) {
      if (changed) {
        hapticSelection();
      }
      if (reducedMotion) {
        cancelAnimation(phase);
        openProgress.set(0);
        stopProgress.set(0);
        // Defer unmount slightly outside render.
        const t = setTimeout(() => setRendered(false), 0);
        return () => clearTimeout(t);
      }
      stopProgress.set(withTiming(0, { duration: 150, easing: Easing.in(Easing.cubic) }));
      openProgress.set(
        withTiming(0, { duration: 240, easing: Easing.inOut(Easing.cubic) }, finished => {
          if (finished) {
            cancelAnimation(phase);
            runOnJS(setRendered)(false);
          }
        }),
      );
    }
    return undefined;
  }, [openProgress, phase, reducedMotion, rendered, stopProgress, visible]);

  useEffect(() => {
    return () => {
      cancelAnimation(phase);
      cancelAnimation(openProgress);
      cancelAnimation(stopProgress);
      cancelAnimation(smoothLevel);
      cancelAnimation(listeningProgress);
    };
  }, [listeningProgress, openProgress, phase, smoothLevel, stopProgress]);

  const dockStyle = useAnimatedStyle(() => ({
    height: interpolate(openProgress.value, [0, 1], [0, DOCK_HEIGHT], Extrapolation.CLAMP),
    opacity: interpolate(openProgress.value, [0, 0.25, 1], [0, 0.9, 1], Extrapolation.CLAMP),
  }));

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: interpolate(openProgress.value, [0, 1], [44, 0], Extrapolation.CLAMP) }],
  }));

  const pillStyle = useAnimatedStyle(() => ({
    opacity: interpolate(openProgress.value, [0, 0.3, 1], [0, 0.85, 1], Extrapolation.CLAMP),
    transform: [
      { translateY: interpolate(openProgress.value, [0, 1], [16, 0], Extrapolation.CLAMP) },
      { scale: interpolate(openProgress.value, [0, 1], [0.88, 1], Extrapolation.CLAMP) },
    ],
    borderColor: `rgba(122, 162, 247, ${(0.08 + listeningProgress.value * (0.06 + smoothLevel.value * 0.32)) * openProgress.value})`,
  }));

  const glowStyle = useAnimatedStyle(() => ({
    opacity: interpolate(openProgress.value, [0, 0.5, 1], [0, 0.06, (0.04 + (0.1 + smoothLevel.value * 0.18) * listeningProgress.value)], Extrapolation.CLAMP),
    transform: [{ scale: 0.92 + openProgress.value * 0.08 + smoothLevel.value * listeningProgress.value * 0.1 }],
  }));

  const stopWrapStyle = useAnimatedStyle(() => ({
    opacity: interpolate(stopProgress.value, [0, 0.4, 1], [0, 0.9, 1], Extrapolation.CLAMP),
    transform: [
      { translateX: interpolate(stopProgress.value, [0, 1], [-10, 0], Extrapolation.CLAMP) },
      { scale: interpolate(stopProgress.value, [0, 1], [0.72, 1], Extrapolation.CLAMP) * stopPressScale.value },
    ],
  }));

  const stopSquareStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${interpolate(stopProgress.value, [0, 1], [-22, 0], Extrapolation.CLAMP)}deg` }],
  }));

  if (!rendered) return null;

  return (
    <Animated.View
      accessibilityLabel={listening ? 'Voice dictation active' : 'Voice dictation connecting'}
      pointerEvents={visible ? 'auto' : 'none'}
      style={[
        styles.dockOuter,
        {
          marginHorizontal: flushMarginHorizontal,
          marginBottom: flushMarginBottom,
        },
        dockStyle,
      ]}
    >
      <Animated.View style={[styles.dockInner, sheetStyle]}>
        <View style={styles.row}>
          <View style={styles.pillContainer}>
            <Animated.View pointerEvents="none" style={[styles.pillGlow, glowStyle]} />
            <Animated.View style={[styles.pill, pillStyle]} accessible={false}>
              {BAR_WEIGHTS.map((weight, index) => (
                <WaveformBar
                  key={index}
                  index={index}
                  weight={weight}
                  phase={phase}
                  smoothLevel={smoothLevel}
                  listeningProgress={listeningProgress}
                  openProgress={openProgress}
                  reducedMotion={reducedMotion}
                />
              ))}
            </Animated.View>
          </View>
          <Animated.View style={stopWrapStyle}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Stop dictation"
              onPressIn={() => {
                stopPressScale.set(withTiming(0.88, { duration: 90 }));
              }}
              onPressOut={() => {
                stopPressScale.set(withSpring(1, { damping: 16, stiffness: 320 }));
              }}
              onPress={onStop}
              style={({ pressed }) => [styles.stop, pressed && styles.stopPressed]}
            >
              <Animated.View style={[styles.stopSquare, stopSquareStyle]} />
            </Pressable>
          </Animated.View>
        </View>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  dockOuter: {
    overflow: 'hidden',
    backgroundColor: colors.dock,
    borderTopWidth: 1,
    borderTopColor: colors.hairline,
  },
  dockInner: {
    height: DOCK_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    width: '100%',
  },
  pillContainer: {
    position: 'relative',
    width: 266,
    maxWidth: '78%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillGlow: {
    position: 'absolute',
    left: 10,
    right: 10,
    top: 4,
    bottom: 4,
    borderRadius: 20,
    backgroundColor: colors.accent,
  },
  pill: {
    width: '100%',
    height: 54,
    paddingHorizontal: 12,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(122, 162, 247, 0.14)',
    backgroundColor: 'rgba(41, 46, 66, 0.82)',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  bar: {
    flex: 1,
    height: 44,
    borderRadius: 2,
    backgroundColor: colors.accent,
  },
  stop: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
  },
  stopPressed: {
    backgroundColor: colors.raised,
  },
  stopSquare: {
    width: 12,
    height: 12,
    borderRadius: 3,
    backgroundColor: colors.danger,
  },
  micSonar: {
    position: 'absolute',
    borderWidth: 1.75,
    borderColor: colors.accent,
  },
});
