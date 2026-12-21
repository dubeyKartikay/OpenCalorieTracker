import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { usePathname, useSegments } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { bootstrap } from './bootstrap';
import type { AppRuntime } from './runtime';
import { localDate, shiftDate } from './controller';
import type { AppController, AppPreferences, DraftCaptureInput } from './controller';
import { AIError } from '../ai';
import type { AIErrorCode, DraftActivity, MealCaptureStage } from '../ai';
import type { MealTemplate, OfflinePhotoDraft, Quantity, WaterLog } from '../domain';
import type { HealthCapability, HealthPermissionsState } from '../health';
import { colors, MIN_TOUCH_TARGET, spacing } from '../ui/tokens';
import { LaunchBrand } from '../ui/components/LaunchBrand';
import { getLaunchBrandHeight } from '../ui/components/launchBrandState';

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
  useSyncExternalStore(runtime.controller.subscribe, runtime.controller.getRevision, runtime.controller.getRevision);
  return runtime;
}
export function useAsyncResource<T>(load: () => Promise<T>, resourceKey?: string) {
  const [state, setState] = useState<{ load: () => Promise<T>; key?: string; value?: T; error: string | null; loading: boolean }>({
    load,
    ...(resourceKey === undefined ? {} : { key: resourceKey }),
    error: null,
    loading: true,
  });
  useEffect(() => {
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
  }, [load, resourceKey]);
  if (resourceKey !== undefined && state.key !== resourceKey) {
    return { load, key: resourceKey, value: undefined as T | undefined, error: null, loading: true };
  }
  return state.load === load ? state : { ...state, error: null, loading: true };
}
export function useHistoryDay(date: string) {
  const { controller } = useAppRuntime();
  const revision = controller.getRevision();
  return useAsyncResource(useCallback(() => { void revision; return controller.day(date); }, [controller, date, revision]), date);
}
export function useTodayDiary() { return useHistoryDay(localDate()); }
export function useTodayWater(date = localDate()) {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource<{ totalMl: number; logs: WaterLog[] }>(useCallback(() => {
    void revision; return controller.getDailyWater(date);
  }, [controller, date, revision]), date);
}
export function useOfflinePhotoDrafts() {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource<OfflinePhotoDraft[]>(useCallback(() => {
    void revision; return controller.listOfflinePhotoDrafts();
  }, [controller, revision]));
}
export function useHealthStatus() {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource<{ capability: HealthCapability; permissions: HealthPermissionsState; nutritionWriteEnabled: boolean; weightReadEnabled: boolean }>(useCallback(() => {
    void revision; return controller.getHealthStatus();
  }, [controller, revision]));
}
export function usePreferences() {
  const { controller } = useAppRuntime();
  const revision = controller.getRevision();
  const cached = cachedPreferences.get(controller);
  const resource = useAsyncResource(
    useCallback(async () => {
      void revision;
      const value = await controller.getPreferences();
      cachedPreferences.set(controller, value);
      return value;
    }, [controller, revision]),
  );
  if (resource.value === undefined && cached !== undefined) {
    return { ...resource, value: cached };
  }
  return resource;
}
export function useTodaySuggestions(limit = 3) {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource(useCallback(() => { void revision; return controller.getTodaySuggestions(limit); }, [controller, limit, revision]));
}
export function useRecipeBatches(recipeId: string) {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource(useCallback(() => { void revision; return controller.listBatches(recipeId); }, [controller, recipeId, revision]), recipeId);
}
export function useWeekSummary(endDate = localDate()) {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource(useCallback(() => { void revision; return controller.getWeekSummary(endDate); }, [controller, endDate, revision]), endDate);
}
export function useProgressData(range = 7, endDate = localDate()) {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource(useCallback(() => { void revision; return controller.progress(range, endDate); }, [controller, range, endDate, revision]), `${range}:${endDate}`);
}
export function useDateRangeCalendarLoader() {
  const { controller } = useAppRuntime();
  return useCallback(async (start: string, end: string) => {
    const days = [];
    for (let cursor = start; cursor <= end; cursor = shiftDate(cursor, 7)) {
      days.push(...await controller.getWeekSummary(shiftDate(cursor, 6)));
    }
    return days;
  }, [controller]);
}
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (value === '' || delayMs <= 0) {
      const immediate = setTimeout(() => setDebounced(value), 0);
      return () => clearTimeout(immediate);
    }
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, value]);
  return value === '' ? value : debounced;
}
export function useCatalogSearch(query: string, debounceMs = 180) {
  const { controller } = useAppRuntime();
  const revision = controller.getRevision();
  const normalized = query.trim();
  const debounced = useDebouncedValue(normalized, debounceMs);
  const resource = useAsyncResource(
    useCallback(() => { void revision; return controller.search(debounced); }, [controller, debounced, revision]),
    debounced,
  );
  return { ...resource, debouncing: normalized !== debounced };
}
export function usePacksManager() {
  const runtime = useAppRuntime();
  const revision = runtime.controller.getRevision();
  return { ...useAsyncResource(useCallback(() => { void revision; return runtime.controller.listPacks(); }, [runtime, revision])), runtime };
}
export function useAction() {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError(null);
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { pending.current = false; setBusy(false); }
  };
  return { busy, error, run };
}

export function useAIStatus() {
  const { controller } = useAppRuntime(); const revision = controller.getRevision();
  return useAsyncResource(useCallback(() => { void revision; return controller.getAIStatus(); }, [controller, revision]));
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
  stage: MealCaptureStage;
  activity: DraftActivity[];
  started: number;
}
const draftActions = new WeakMap<AppController, {
  busy: boolean;
  actionError: DraftActionError | null;
  lastCapture: NormalizedCaptureInput | null;
  capturing: ActiveCaptureState | null;
  listeners: Set<() => void>;
  abortController: AbortController | null;
  activeRunId: number;
  photoUri: string | null;
}>();
function draftStateFor(controller: AppController) {
  let state = draftActions.get(controller);
  if (!state) {
    state = { listeners: new Set(), busy: false, actionError: null, lastCapture: null, capturing: null, abortController: null, activeRunId: 0, photoUri: null };
    draftActions.set(controller, state);
  }
  return state;
}
export function useActiveDraft() {
  const { controller } = useAppRuntime();
  const actionState = draftStateFor(controller);
  // Tool responses should not invalidate the diary, preferences or every paginated search.
  const capturing = useSyncExternalStore(useCallback((notify: () => void) => {
    const { listeners } = draftStateFor(controller);
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  }, [controller]), () => draftStateFor(controller).capturing, () => null);
  const run = async <T,>(
    context: { operation: 'capture' | 'draft'; meal: string; date: string },
    action: (runId: number) => Promise<T>,
  ): Promise<T | undefined> => {
    if (actionState.busy) return;
    const runId = ++actionState.activeRunId;
    actionState.busy = true; actionState.actionError = null; controller.refresh();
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
        controller.refresh();
      }
    }
  };
  return {
    draft: controller.getActiveDraft(),
    photoUri: actionState.photoUri,
    busy: actionState.busy,
    capturing,
    error: actionState.actionError?.message ?? null,
    actionError: actionState.actionError,
    lastCapture: actionState.lastCapture,
    clearError: () => { actionState.actionError = null; controller.refresh(); },
    cancelCapture: () => {
      if (!actionState.abortController) return;
      const activeAbort = actionState.abortController;
      actionState.activeRunId += 1;
      actionState.abortController = null;
      actionState.capturing = null;
      actionState.busy = false;
      actionState.actionError = null;
      activeAbort.abort();
      controller.refresh();
    },
    capture: (input: CaptureInput) => {
      const normalized: NormalizedCaptureInput = { ...input, date: input.date ?? localDate() };
      return run({ operation: input.revision ? 'draft' : 'capture', meal: normalized.meal, date: normalized.date }, async (runId) => {
        const abort = new AbortController();
        actionState.abortController = abort;
        if (!normalized.revision) actionState.lastCapture = normalized;
        actionState.capturing = { ...normalized, stage: 'extracting', activity: [], started: Date.now() };
        controller.refresh();
        const update = (patch: Partial<Pick<ActiveCaptureState, 'activity' | 'stage'>>) => {
          if (actionState.activeRunId !== runId || actionState.abortController !== abort || !actionState.capturing) return;
          actionState.capturing = { ...actionState.capturing, ...patch };
          for (const notify of actionState.listeners) notify();
        };
        try {
          const proposal = await controller.captureMealWithAI({
            ...normalized,
            signal: abort.signal,
            onActivity: activity => update({ activity }),
            onStage: stage => update({ stage }),
          });
          if (actionState.activeRunId !== runId || actionState.abortController !== abort || abort.signal.aborted) return undefined;
          if (!normalized.revision) actionState.photoUri = normalized.imageDataUrl ?? null;
          return proposal;
        } finally {
          if (actionState.abortController === abort) {
            actionState.abortController = null;
            actionState.capturing = null;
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
    updateItemQuantity: (index: number, quantity: Quantity) => controller.updateDraftItemQuantity(index, quantity),
    saveAsMeal: (name: string): Promise<MealTemplate | undefined> => {
      const draft = controller.getActiveDraft();
      if (!draft) return Promise.resolve(undefined);
      return run({ operation: 'draft', meal: draft.meal, date: draft.date }, () => controller.saveActiveDraftAsMeal(name));
    },
    confirmAll: (idempotencyPrefix?: string) => {
      const active = controller.getActiveDraft();
      const context = active
        ? { operation: 'draft' as const, meal: active.meal, date: active.date }
        : { operation: 'draft' as const, meal: '', date: localDate() };
      return run(context, async () => {
        const entries = await controller.confirmActiveDraft(idempotencyPrefix);
        actionState.lastCapture = null;
        actionState.photoUri = null;
        return entries;
      });
    },
    discard: () => { actionState.actionError = null; actionState.lastCapture = null; actionState.photoUri = null; controller.discardActiveDraft(); },
  };
}
