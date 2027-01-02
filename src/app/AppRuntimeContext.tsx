import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useNavigation, usePathname, useSegments } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { bootstrap } from './bootstrap';
import type { AppRuntime } from './runtime';
import { localDate } from './controller';
import type { AppController, AppPreferences, DraftCaptureInput, ResourceScope } from './controller';
import { resolveDayBridge, resolveHistoryWeekBridge, type BridgedDay, type BridgedWeek } from './diaryBridge';
import { AIError } from '../ai';
import type { AIErrorCode, DraftActivity, MealCaptureStage } from '../ai';
import type { MealTemplate, Quantity } from '../domain';
import { colors, MIN_TOUCH_TARGET, spacing } from '../ui/tokens';
import { LaunchBrand } from '../ui/components/LaunchBrand';
import { getLaunchBrandHeight } from '../ui/components/launchBrandState';
import { createSingleFlightCoalescer } from '../ui/components/foodSearchState';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' || Platform.OS !== 'web' ? useLayoutEffect : useEffect;

interface LaunchBrandContextValue {
  settled: boolean;
  acquire: () => () => void;
  releaseStartupHandoff: () => void;
}

const RuntimeContext = createContext<AppRuntime | null>(null);
const LaunchBrandContext = createContext<LaunchBrandContextValue | null>(null);
const cachedPreferences = new WeakMap<AppController, AppPreferences>();

export function cachePreferences(controller: AppController, preferences: AppPreferences) {
  cachedPreferences.set(controller, preferences);
}

export function AppRuntimeProvider({ children }: React.PropsWithChildren) {
  const { height } = useWindowDimensions();
  const pathname = usePathname();
  const segments = useSegments();
  const [runtime, setRuntime] = useState<AppRuntime | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [brandHolders, setBrandHolders] = useState(0);
  const [brandSettled, setBrandSettled] = useState(false);
  const settleBrand = useCallback(() => setBrandSettled(true), []);
  const [pendingOnboardingHandoff, setPendingOnboardingHandoff] = useState(false);

  const acquireLaunchBrand = useCallback(() => {
    setBrandHolders(count => count + 1);
    return () => setBrandHolders(count => Math.max(0, count - 1));
  }, []);

  const releaseStartupHandoff = useCallback(() => {
    setPendingOnboardingHandoff(false);
  }, []);

  const launchBrandContextValue = useMemo<LaunchBrandContextValue>(
    () => ({ acquire: acquireLaunchBrand, releaseStartupHandoff, settled: brandSettled }),
    [acquireLaunchBrand, releaseStartupHandoff, brandSettled],
  );

  useEffect(() => {
    let active = true;
    let opened: AppRuntime | null = null;
    const closeOpened = () => {
      if (!opened) return;
      const toClose = opened;
      opened = null;
      void toClose.controller.close().catch(() => {});
    };

    bootstrap()
      .then(async value => {
        opened = value;
        if (!active) {
          closeOpened();
          return;
        }
        const initialPreferences = await value.controller.getPreferences();
        if (!active) {
          closeOpened();
          return;
        }
        cachedPreferences.set(value.controller, initialPreferences);
        if (!initialPreferences.onboardingCompleted) {
          setPendingOnboardingHandoff(true);
        }
        setRuntime(value);
      })
      .catch(reason => {
        closeOpened();
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      active = false;
      closeOpened();
    };
  }, [attempt]);

  const handleRetry = useCallback(() => {
    setError(null);
    setAttempt(value => value + 1);
  }, []);

  const brandHeight = getLaunchBrandHeight(height);
  const firstSegment = segments[0];
  const isOnboardingStartupPath =
    firstSegment === '(tabs)' ||
    firstSegment === 'onboarding' ||
    pathname === '/' ||
    pathname === '/index' ||
    pathname === '/history' ||
    pathname === '/progress' ||
    pathname === '/library' ||
    pathname === '/onboarding';
  const brandVisible = !runtime || (pendingOnboardingHandoff && isOnboardingStartupPath) || brandHolders > 0;
  const brandMode = runtime ? 'onboarding' : error !== null ? 'error' : attempt > 0 ? 'retry' : 'launch';

  return (
    <View style={runtimeStyles.root}>
      {runtime ? (
        <RuntimeContext.Provider value={runtime}>
          <LaunchBrandContext.Provider value={launchBrandContextValue}>
            {children}
          </LaunchBrandContext.Provider>
        </RuntimeContext.Provider>
      ) : error !== null ? (
        <SafeAreaView style={runtimeStyles.loadingScreen}>
          <View style={{ height: brandHeight }} />
          <ScrollView
            style={runtimeStyles.loadingScroll}
            contentContainerStyle={runtimeStyles.loading}
            showsVerticalScrollIndicator={false}
          >
            <Text accessibilityRole="alert" style={runtimeStyles.errorText}>{error}</Text>
            <Pressable accessibilityRole="button" onPress={handleRetry} style={runtimeStyles.retryButton}>
              <Text style={runtimeStyles.retryText}>Retry storage initialization</Text>
            </Pressable>
          </ScrollView>
        </SafeAreaView>
      ) : null}
      {brandVisible && <LaunchBrand key={attempt} mode={brandMode} onSettled={settleBrand} />}
    </View>
  );
}

/** Keeps the shared launch brand overlay visible while `active` is true, without resizing screens. */
export function useLaunchBrand(active: boolean) {
  const brand = useContext(LaunchBrandContext);
  const acquire = brand?.acquire;
  useIsomorphicLayoutEffect(() => {
    if (active) return acquire?.();
  }, [active, acquire]);
  return brand?.settled ?? true;
}

/** Releases the startup-to-onboarding brand hold once the active route has mounted and taken ownership. */
export function useReleaseLaunchBrandHandoff(ready = true) {
  const brand = useContext(LaunchBrandContext);
  useIsomorphicLayoutEffect(() => {
    if (!ready || !brand) return;
    brand.releaseStartupHandoff();
  }, [brand, ready]);
}

const runtimeStyles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.ground },
  loadingScreen: { flex: 1, backgroundColor: colors.ground },
  loadingScroll: { flex: 1 },
  loading: { flexGrow: 1, justifyContent: 'center', padding: spacing.s24, gap: spacing.s16 },
  errorText: { color: colors.muted, lineHeight: 24 },
  retryButton: { minHeight: MIN_TOUCH_TARGET, paddingVertical: spacing.s8, justifyContent: 'center' },
  retryText: { color: colors.accent },
});
export function useAppRuntime() {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error('AppRuntimeProvider is required');
  return runtime;
}
// Keep inactive tabs out of foreground writes. Focus checks the latest snapshot
// even if the screen missed several notifications while it was covered.
function useControllerSnapshot<T>(read: (controller: AppController) => T) {
  const { controller } = useAppRuntime();
  const navigation = useNavigation();
  const subscribe = useCallback((notify: () => void) => {
    const offFocus = navigation.addListener('focus', notify);
    const unsubscribe = controller.subscribe(() => { if (navigation.isFocused()) notify(); });
    return () => { offFocus(); unsubscribe(); };
  }, [controller, navigation]);
  const snapshot = () => read(controller);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
export function useResourceRevision(...scopes: [ResourceScope, ...ResourceScope[]]) {
  return useControllerSnapshot(controller => controller.getResourceRevision(...scopes));
}
export function useUndoAction() {
  return useControllerSnapshot(controller => controller.undoAction);
}

export function useAsyncResource<T>(load: () => Promise<T>, resourceKey?: string, enabled = true) {
  const [state, setState] = useState<{ load: () => Promise<T>; key?: string; value?: T; error: string | null; loading: boolean }>({
    load,
    ...(resourceKey === undefined ? {} : { key: resourceKey }),
    error: null,
    loading: true,
  });
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    load()
      .then(value => {
        if (active) {
          setState({ load, ...(resourceKey === undefined ? {} : { key: resourceKey }), value, error: null, loading: false });
        }
      })
      .catch(error => {
        if (active) {
          setState(previous => ({
            load,
            ...(resourceKey === undefined ? {} : { key: resourceKey }),
            ...(resourceKey !== undefined && previous.key !== resourceKey ? {} : { value: previous.value }),
            error: error instanceof Error ? error.message : String(error),
            loading: false,
          }));
        }
      });
    return () => { active = false; };
  }, [enabled, load, resourceKey]);
  if (resourceKey !== undefined && state.key !== resourceKey) {
    return { load, key: resourceKey, value: undefined as T | undefined, error: null, loading: true };
  }
  return state.load === load ? state : { ...state, error: null, loading: true };
}
// Subscribers mounting together share one read. Never reuse a promise across
// revisions, and release it on settlement (especially important for photos).
const pendingReads = new WeakMap<AppController, Map<string, Promise<unknown>>>();
function useSharedRead<T>(resource: string, revision: number, load: (controller: AppController) => Promise<T>) {
  const { controller } = useAppRuntime();
  return useAsyncResource(useCallback(() => {
    let reads = pendingReads.get(controller);
    if (!reads) {
      reads = new Map();
      pendingReads.set(controller, reads);
    }
    const key = `${resource}:${revision}`;
    const existing = reads.get(key);
    if (existing) return existing as Promise<T>;
    const promise = load(controller).finally(() => reads.delete(key));
    reads.set(key, promise);
    return promise;
  }, [controller, load, resource, revision]), resource);
}
export function useTodayDiary() {
  const date = localDate();
  const { controller } = useAppRuntime();
  const revision = useResourceRevision('diary', 'goals');
  const resource = useSharedRead(`day:${date}`, revision,
    useCallback(async app => ({ revision, data: await app.day(date) }), [date, revision]));
  type DayData = Awaited<ReturnType<AppController['day']>>;
  const [bridged, setBridged] = useState<BridgedDay<DayData> | null>(null);
  const { resolvedRevision, value, nextBridged } = useMemo(() => resolveDayBridge({
    controller,
    date,
    revision,
    loaded: resource.value,
    bridged,
    bridge: (targetDate, fromRevision, previous) => controller.dayAfterAdd(targetDate, fromRevision, previous),
  }), [bridged, controller, date, resource.value, revision]);
  if (nextBridged !== bridged) setBridged(nextBridged);
  return { ...resource, revision: resolvedRevision, value };
}

export function useTodayWater(date = localDate()) {
  return useSharedRead(`water:${date}`, useResourceRevision('water'),
    useCallback(controller => controller.getDailyWater(date), [date]));
}
export function useOfflinePhotoDrafts() {
  return useSharedRead('photos', useResourceRevision('photos'), useCallback(controller => controller.listOfflinePhotoDrafts(), []));
}
export function useHealthStatus() {
  return useSharedRead('health', useResourceRevision('health', 'preferences'), useCallback(controller => controller.getHealthStatus(), []));
}
export function usePreferences() {
  const { controller } = useAppRuntime();
  const cached = cachedPreferences.get(controller);
  const resource = useSharedRead('preferences', useResourceRevision('preferences'), useCallback(async app => {
    const value = await app.getPreferences();
    cachedPreferences.set(app, value);
    return value;
  }, []));
  if (resource.value === undefined && cached !== undefined) return { ...resource, value: cached };
  return resource;
}
export function useTodaySuggestions(limit = 3) {
  return useSharedRead(`suggestions:${limit}`, useResourceRevision('library', 'packs'),
    useCallback(controller => controller.getTodaySuggestions(limit), [limit]));
}
export function useRecipeBatches(recipeId: string) {
  return useSharedRead(`batches:${recipeId}`, useResourceRevision('batches'),
    useCallback(controller => controller.listBatches(recipeId), [recipeId]));
}
// Keep the last complete result (including its dates) while changing ranges.
// The unkeyed resource cancels superseded reads without clearing the screen.
export function useHistoryWeek(requestedDate: string, end: string) {
  const { controller } = useAppRuntime();
  const revision = useResourceRevision('diary', 'goals');
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(count => count + 1), []);
  const resource = useAsyncResource(useCallback(async () => {
    void attempt;
    return { end, revision, days: await controller.historyWeek(end) };
  }, [attempt, controller, end, revision]));
  const week = resource.value;
  const [lastDate, setLastDate] = useState(requestedDate);
  const date = week && week.end !== end ? lastDate : requestedDate;
  if (date !== lastDate) setLastDate(date);
  type WeekDay = Awaited<ReturnType<AppController['historyWeek']>>[number];
  const [bridged, setBridged] = useState<BridgedWeek<WeekDay> | null>(null);
  const { resolvedRevision, days, nextBridged } = useMemo(() => resolveHistoryWeekBridge({
    controller,
    revision,
    loaded: week,
    bridged,
    bridgeDay: (day, fromRevision) => {
      const updated = controller.dayAfterAdd(day.date, fromRevision, day);
      return updated ? { date: day.date, ...updated } : undefined;
    },
  }), [bridged, controller, revision, week]);
  if (nextBridged !== bridged) setBridged(nextBridged);
  return {
    date,
    end: week?.end ?? end,
    days,
    revision: resolvedRevision,
    error: resource.error,
    pending: resource.loading && date !== requestedDate,
    retry,
  };
}
export function useProgressData(range: number, end: string) {
  const { controller } = useAppRuntime();
  const revision = useResourceRevision('diary', 'goals', 'weight');
  return useAsyncResource(useCallback(async () => {
    void revision;
    return { range, end, ...await controller.progress(range, end) };
  }, [controller, end, range, revision]));
}
export function useDateRangeCalendarLoader() {
  const { controller } = useAppRuntime();
  return useCallback((start: string, end: string) => controller.getCalendarSummary(start, end), [controller]);
}
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (delayMs <= 0) return;
    if (value === '') {
      const immediate = setTimeout(() => setDebounced(value), 0);
      return () => clearTimeout(immediate);
    }
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, value]);
  return delayMs <= 0 || value === '' ? value : debounced;
}
const EMPTY_CATALOG_SEARCH_RESULT: Awaited<ReturnType<AppController['search']>> = {
  yours: [],
  database: [],
  hasMoreYours: false,
  hasMoreDatabase: false,
};

export function useCatalogSearch(query: string, debounceMs = 0) {
  const { controller } = useAppRuntime();
  const revision = useResourceRevision('library', 'packs', 'preferences');
  const normalized = query.trim();
  const debounced = useDebouncedValue(normalized, debounceMs);
  const [state, setState] = useState<{
    key: string;
    revision: number;
    value?: Awaited<ReturnType<AppController['search']>>;
    error: string | null;
    loading: boolean;
  }>({ key: '', revision, value: EMPTY_CATALOG_SEARCH_RESULT, error: null, loading: false });
  const scheduledScope = debounced ? `${debounced}:${revision}` : '';
  const [prevScheduledScope, setPrevScheduledScope] = useState(scheduledScope);
  if (scheduledScope !== prevScheduledScope) {
    setPrevScheduledScope(scheduledScope);
    if (scheduledScope) {
      setState(prev => (prev.loading ? prev : { ...prev, loading: true }));
    } else if (state.loading) {
      setState(prev => ({ ...prev, loading: false }));
    }
  }

  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  type CatalogRequest = { controller: AppController; runId: number; query: string; revision: number };
  const coalescerRef = useRef<ReturnType<typeof createSingleFlightCoalescer<CatalogRequest>> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const coalescer = createSingleFlightCoalescer<CatalogRequest>((req, signal) =>
      req.controller.search(req.query, { signal })
        .then(value => {
          if (signal.aborted || !mountedRef.current || runIdRef.current !== req.runId) return;
          setState({ key: req.query, revision: req.revision, value, error: null, loading: false });
        })
        .catch(reason => {
          if (signal.aborted || !mountedRef.current || runIdRef.current !== req.runId) return;
          setState(prev => ({
            key: req.query,
            revision: req.revision,
            ...(prev.key === req.query ? { value: prev.value } : {}),
            error: reason instanceof Error ? reason.message : String(reason),
            loading: false,
          }));
        }),
    );
    coalescerRef.current = coalescer;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      coalescer.dispose();
      coalescerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const runId = ++runIdRef.current;
    if (!debounced) {
      coalescerRef.current?.cancel();
      return;
    }
    coalescerRef.current?.schedule({ controller, runId, query: debounced, revision });
  }, [controller, debounced, revision]);

  if (!debounced) {
    return {
      key: '',
      value: EMPTY_CATALOG_SEARCH_RESULT,
      error: null,
      loading: false,
      debouncing: normalized !== debounced,
    };
  }
  const stale = state.key !== debounced;
  const loading = stale || state.revision !== revision || state.loading;
  return {
    key: debounced,
    value: stale ? undefined : state.value,
    error: stale ? null : state.error,
    loading,
    debouncing: normalized !== debounced,
  };
}
export function usePacksManager() {
  const runtime = useAppRuntime();
  const revision = useResourceRevision('packs');
  return { ...useAsyncResource(useCallback(() => { void revision; return runtime.controller.listPacks(); }, [runtime, revision])), runtime };
}
export function useAction() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (action: () => Promise<unknown>, busyDelayMs = 0) => {
    if (pending.current) return;
    pending.current = true;
    // Lock immediately. A row with its own feedback can skip a second,
    // screen-wide loading render for short local writes.
    const timer = busyDelayMs > 0 ? setTimeout(() => setBusy(true), busyDelayMs) : null;
    if (timer === null) setBusy(true);
    setError(null);
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally {
      if (timer !== null) clearTimeout(timer);
      pending.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, error, run };
}

export function useAIStatus() {
  const resource = useSharedRead('ai', useResourceRevision('ai', 'preferences'), useCallback(controller => controller.getAIStatus(), []));
  // Keep the last resolved AI status usable during background refreshes; the controller enforces live consent/credentials on submit.
  return resource.value ? { ...resource, loading: false } : resource;
}

// Capture can start in Library and finish in Today or History. Keep its action state and photo with the controller.
type CaptureInput = Omit<DraftCaptureInput, 'onActivity' | 'onStage' | 'signal'>;
type NormalizedCaptureInput = CaptureInput & { date: string };
export interface DraftActionError {
  message: string;
  code?: AIErrorCode | undefined;
  operation: 'capture' | 'draft';
  meal: string;
  date: string;
}
export interface ActiveCaptureState {
  text: string;
  imageDataUrl?: string | undefined;
  meal: string;
  date: string;
  revision?: boolean | undefined;
  stage: MealCaptureStage;
  activity: DraftActivity[];
  started: number;
}
export interface CaptureOutcome {
  started: number;
  meal: string;
  requestedMeal?: string | undefined;
  date: string;
  revision: boolean;
  status: 'succeeded' | 'failed' | 'cancelled';
  activity: DraftActivity[];
}
interface DraftActionState {
  version: number;
  busy: boolean;
  actionError: DraftActionError | null;
  lastCapture: NormalizedCaptureInput | null;
  capturing: ActiveCaptureState | null;
  lastCaptureOutcome: CaptureOutcome | null;
  auxSettling: Map<string, number>;
  listeners: Set<() => void>;
  abortController: AbortController | null;
  activeRunId: number;
}
const draftActions = new WeakMap<AppController, DraftActionState>();
function draftStateFor(controller: AppController): DraftActionState {
  let state = draftActions.get(controller);
  if (!state) {
    state = {
      version: 0,
      listeners: new Set(),
      busy: false,
      actionError: null,
      lastCapture: null,
      capturing: null,
      lastCaptureOutcome: null,
      auxSettling: new Map(),
      abortController: null,
      activeRunId: 0,
    };
    draftActions.set(controller, state);
  }
  return state;
}
function notifyDraftState(state: DraftActionState) {
  state.version += 1;
  for (const notify of state.listeners) notify();
}
function auxSettlingKey(meal: string, date: string) {
  return `${date}:${meal}`;
}
export function useActiveDraft() {
  const { controller } = useAppRuntime();
  const actionState = draftStateFor(controller);
  // Draft action lifecycle updates stay local to draft consumers so Stop/tool events
  // never invalidate unrelated diary, preference, or AI-status async hooks.
  useSyncExternalStore(useCallback((notify: () => void) => {
    const { listeners } = draftStateFor(controller);
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  }, [controller]), () => draftStateFor(controller).version, () => 0);
  const beginAuxSettling = useCallback((meal: string, date: string) => {
    const state = draftStateFor(controller);
    const key = auxSettlingKey(meal, date);
    state.auxSettling.set(key, (state.auxSettling.get(key) ?? 0) + 1);
    notifyDraftState(state);
  }, [controller]);
  const endAuxSettling = useCallback((meal: string, date: string) => {
    const state = draftStateFor(controller);
    const key = auxSettlingKey(meal, date);
    const next = (state.auxSettling.get(key) ?? 0) - 1;
    if (next <= 0) state.auxSettling.delete(key);
    else state.auxSettling.set(key, next);
    notifyDraftState(state);
  }, [controller]);
  const isAuxSettling = useCallback((meal: string, date: string) => {
    return (draftStateFor(controller).auxSettling.get(auxSettlingKey(meal, date)) ?? 0) > 0;
  }, [controller]);
  const getLastCaptureOutcome = useCallback(() => draftStateFor(controller).lastCaptureOutcome, [controller]);
  const run = async <T,>(
    context: { operation: 'capture' | 'draft'; meal: string; date: string },
    action: (runId: number) => Promise<T>,
  ): Promise<T | undefined> => {
    if (actionState.busy) return;
    const runId = ++actionState.activeRunId;
    actionState.busy = true;
    actionState.actionError = null;
    notifyDraftState(actionState);
    try { return await action(runId); }
    catch (reason) {
      if (actionState.activeRunId === runId) {
        actionState.actionError = {
          message: reason instanceof Error ? reason.message : String(reason),
          ...(reason instanceof AIError ? { code: reason.code } : {}),
          ...context,
        };
      }
      return undefined;
    }
    finally {
      if (actionState.activeRunId === runId) {
        actionState.busy = false;
        notifyDraftState(actionState);
      }
    }
  };
  const draft = useControllerSnapshot(app => app.getActiveDraft());
  return {
    draft,
    photoUri: draft?.imageDataUrl ?? null,
    busy: actionState.busy,
    capturing: actionState.capturing,
    lastCaptureOutcome: actionState.lastCaptureOutcome,
    getLastCaptureOutcome,
    beginAuxSettling,
    endAuxSettling,
    isAuxSettling,
    error: actionState.actionError?.message ?? null,
    actionError: actionState.actionError,
    lastCapture: actionState.lastCapture,
    clearError: () => {
      if (actionState.actionError === null) return;
      actionState.actionError = null;
      notifyDraftState(actionState);
    },
    cancelCapture: () => {
      if (!actionState.abortController) return;
      const activeAbort = actionState.abortController;
      const prior = actionState.capturing;
      actionState.activeRunId += 1;
      actionState.abortController = null;
      actionState.capturing = null;
      actionState.busy = false;
      actionState.actionError = null;
      if (prior) {
        actionState.lastCaptureOutcome = {
          started: prior.started,
          meal: prior.meal,
          date: prior.date,
          revision: Boolean(prior.revision),
          status: 'cancelled',
          activity: [],
        };
      }
      activeAbort.abort();
      notifyDraftState(actionState);
    },
    capture: (input: CaptureInput) => {
      const normalized: NormalizedCaptureInput = { ...input, date: input.date ?? localDate() };
      return run({ operation: input.revision ? 'draft' : 'capture', meal: normalized.meal, date: normalized.date }, async (runId) => {
        const abort = new AbortController();
        const started = Date.now();
        let latestActivity: DraftActivity[] = [];
        actionState.abortController = abort;
        if (!normalized.revision) actionState.lastCapture = normalized;
        actionState.lastCaptureOutcome = null;
        actionState.capturing = { ...normalized, stage: 'extracting', activity: [], started };
        notifyDraftState(actionState);
        const update = (patch: Partial<Pick<ActiveCaptureState, 'activity' | 'stage'>>) => {
          if (actionState.activeRunId !== runId || actionState.abortController !== abort || !actionState.capturing) return;
          if (patch.activity) latestActivity = patch.activity;
          actionState.capturing = { ...actionState.capturing, ...patch };
          notifyDraftState(actionState);
        };
        try {
          const proposal = await controller.captureMealWithAI({
            ...normalized,
            signal: abort.signal,
            onActivity: activity => update({ activity }),
            onStage: stage => update({ stage }),
          });
          if (actionState.activeRunId !== runId || actionState.abortController !== abort || abort.signal.aborted) return undefined;
          const finalActivity = controller.getActiveDraft()?.turns.at(-1)?.activity ?? latestActivity;
          actionState.lastCaptureOutcome = {
            started,
            meal: proposal.meal,
            ...(proposal.meal !== normalized.meal ? { requestedMeal: normalized.meal } : {}),
            date: normalized.date,
            revision: Boolean(normalized.revision),
            status: 'succeeded',
            activity: finalActivity,
          };
          return proposal;
        } catch (reason) {
          if (actionState.activeRunId === runId && actionState.abortController === abort && !abort.signal.aborted) {
            actionState.lastCaptureOutcome = {
              started,
              meal: normalized.meal,
              date: normalized.date,
              revision: Boolean(normalized.revision),
              status: 'failed',
              activity: latestActivity,
            };
          }
          throw reason;
        } finally {
          if (actionState.abortController === abort) {
            actionState.abortController = null;
            actionState.capturing = null;
            notifyDraftState(actionState);
          }
        }
      });
    },
    answerQuestion: (questionId: string, optionId: string) => {
      const active = controller.getActiveDraft();
      const context = active
        ? { operation: 'draft' as const, meal: active.meal, date: active.date }
        : { operation: 'draft' as const, meal: '', date: localDate() };
      return run(context, () => controller.answerDraftQuestion(questionId, optionId));
    },
    removeItem: (itemId: string) => controller.removeDraftItem(itemId),
    setMeal: (meal: string) => controller.setActiveDraftMeal(meal),
    updateItemQuantity: (index: number, quantity: Quantity) => controller.updateDraftItemQuantity(index, quantity),
    saveAsMeal: (name: string): Promise<MealTemplate | undefined> => {
      const active = controller.getActiveDraft();
      if (!active) return Promise.resolve(undefined);
      return run({ operation: 'draft', meal: active.meal, date: active.date }, () => controller.saveActiveDraftAsMeal(name));
    },
    confirmAll: (idempotencyPrefix?: string) => {
      const active = controller.getActiveDraft();
      const context = active
        ? { operation: 'draft' as const, meal: active.meal, date: active.date }
        : { operation: 'draft' as const, meal: '', date: localDate() };
      return run(context, async () => {
        const entries = await controller.confirmActiveDraft(idempotencyPrefix);
        actionState.lastCapture = null;
        actionState.lastCaptureOutcome = null;
        return entries;
      });
    },
    discard: () => {
      actionState.actionError = null;
      actionState.lastCapture = null;
      actionState.lastCaptureOutcome = null;
      notifyDraftState(actionState);
      controller.discardActiveDraft();
    },
  };
}
