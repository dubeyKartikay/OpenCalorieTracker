import { z } from 'zod';
import { calculateBatchServing, calculateNutrition, calculateRecipeTotal, calculateWeightTrend, estimateDailyTarget, foodRecordSchema, formatDiaryCsv, formatWeightTrendsCsv, generateId, getActiveGoalForDate, isoDateSchema, MAX_BATCH_FRACTION, nutrientKeys, parseExportBundle, resolveQuantityToBasis, scaleNutrients, sumNutrients } from '../domain';
import type { DiaryEntrySnapshot, FoodRecord, FoodUnit, GoalPeriod, MealTemplate, NutrientAggregate, OfflinePhotoDraft, Quantity, RecipeBatch, RecipeIngredient, TargetInputs, WaterLog } from '../domain';
import { normalizeCatalogUrl, parseCalorieQuery, parseNutrientIntentQuery, SqlitePackAdapter, UserLibraryAdapter, validatePackDatabase } from '../catalog';
import type { FoodSourceRegistry, SearchOptions } from '../catalog';
import { DiaryRepo, GoalsRepo, HealthSyncRepo, LibraryRepo, PacksRepo, PhotoDraftRepo, WaterRepo, deduplicateGoalPeriods, exportBundle, foodKey, GLOBAL_FOOD_UNITS_KEY, restoreBundle } from '../storage';
import type { SqlDatabase } from '../storage';
import { createUnavailableHealthPort, HealthSyncEngine } from '../health';
import type { HealthCapability, HealthPermissionsState, HealthPermissionScope, HealthPlatformPort, HealthWeightImportResult } from '../health';
import { BarcodeResolver, createOpenFoodFactsSearch, OffLookupError, parseNutritionLabelText } from '../barcode';
import type { BarcodeResolution } from '../barcode';
import { AIError, AI_MODEL_OPTIONS, BUNDLED_AI_MODEL_MANIFEST, DEFAULT_AGENT_NAME_HINT, DEFAULT_AI_MODEL, DEFAULT_AI_MODEL_MANIFEST_URL, LEGACY_RETIRED_AI_MODELS, OAUTH_CALLBACK_TIMEOUT_MS, OAUTH_TOKEN_TIMEOUT_MS, OPENAI_DYNAMIC_CLIENT_ID, OAuthTokenError, OpenAIResponsesProvider, applyClarifyingAnswer, buildAuthorizationUrl, captureMealDraft, reviseMealDraft, exchangeAuthorizationCode, extractNutritionLabel, fetchAIModelManifest, fetchOpenAIModelCatalog, generatePkcePair, hasRequiredOAuthScope, pickPreferredAIModel, refreshAccessToken, revokeOAuthToken, verifyOAuthIdToken } from '../ai';
import type { AIAuthMode, AIModelManifest, AIModelOption, AIModelsCatalogState, AIProvider, LoopbackAuthPort, DraftActivity, DraftTurn, MealCaptureStage, MealDraftProposal, NutritionLabelExtraction, PkceCryptoProvider } from '../ai';
import { DEFAULT_BUNDLED_PACKS, DEPRECATED_STARTER_PACK_ID } from './bundledPacks';
import { createMemoryCredentialStore, maskSecretKey } from './credentials';
import type { CredentialStore, OAuthSession } from './credentials';

export const MEALS = ['Breakfast', 'Lunch', 'Snack', 'Dinner'] as const;
export const UNDO_TIMEOUT_MS = 5000;
export type Meal = typeof MEALS[number];
export const localDate = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
export function shiftDate(date: string, days: number) {
  const value = new Date(`${date}T12:00:00`);
  value.setDate(value.getDate() + days);
  return localDate(value);
}
export function parseRouteDate(
  value: string | string[] | undefined,
  options?: { maxDate?: string | null },
): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  if (!trimmed || !isoDateSchema.safeParse(trimmed).success) return undefined;
  const maxDate = options?.maxDate === undefined ? localDate() : options.maxDate;
  if (maxDate && trimmed > maxDate) return undefined;
  return trimmed;
}
export function mealsForDay(
  configuredMeals: readonly string[],
  entries: readonly DiaryEntrySnapshot[],
  extraMeals: readonly (string | null | undefined)[] = [],
): string[] {
  return [...new Set([
    ...configuredMeals,
    ...entries.map(entry => entry.meal),
    ...extraMeals.map(meal => meal?.trim()).filter((meal): meal is string => Boolean(meal)),
  ])];
}

export function defaultQuantity(food: FoodRecord): Quantity {
  const candidates: Quantity[] = food.basis === 'per_serving'
    ? [{ amount: 1, unit: 'serving' }]
    : food.basis === 'per_100ml'
      ? [
          ...(food.serving_ml !== null ? [{ amount: food.serving_ml, unit: 'ml' }] : []),
          { amount: 100, unit: 'ml' },
        ]
      : [
          ...(food.serving_g !== null ? [{ amount: food.serving_g, unit: 'g' }] : []),
          { amount: 100, unit: 'g' },
        ];
  for (const candidate of candidates) {
    try {
      resolveQuantityToBasis(food, candidate);
      return candidate;
    } catch { /* fall through to canonical basis */ }
  }
  return {
    amount: food.basis === 'per_serving' ? 1 : 100,
    unit: food.basis === 'per_serving' ? 'serving' : food.basis === 'per_100ml' ? 'ml' : 'g',
  };
}
export function availableUnits(food: FoodRecord) {
  return [...new Set(['g', 'oz', 'ml', 'serving', ...food.units.map(unit => unit.label)])].filter(unit => {
    try { resolveQuantityToBasis(food, { amount: 1, unit }); return true; } catch { return false; }
  });
}
export const sourceLabel = (food: FoodRecord) => food.source_pack_id ?? (food.provenance_kind === 'user' ? 'Yours' : 'Custom');

function customFoodDefinition(food: FoodRecord): string {
  return JSON.stringify({ ...food, id: '', name: food.name.toLowerCase() });
}

export interface DraftCaptureInput {
  text: string;
  imageDataUrl?: string;
  meal: string;
  availableMeals?: readonly string[];
  date?: string;
  sourcePhotoDraftId?: string;
  signal?: AbortSignal;
  revision?: boolean;
  onActivity?: (activity: DraftActivity[]) => void;
  onStage?: (stage: MealCaptureStage) => void;
}

export interface ControllerDependencies {
  userDb: SqlDatabase; catalog: FoodSourceRegistry; diary: DiaryRepo;
  library: LibraryRepo; goals: GoalsRepo; packs: PacksRepo;
  offCacheDb?: SqlDatabase | null;
  barcodeResolver?: BarcodeResolver;
  credentials?: CredentialStore;
  aiProviderFactory?: ((token: string, mode: 'chatgpt_oauth' | 'api_key') => AIProvider) | undefined;
  loopbackAuth?: LoopbackAuthPort | null;
  waitForOAuthForeground?: (signal: AbortSignal) => Promise<void>;
  pkceCrypto?: PkceCryptoProvider | null;
  aiFetch?: typeof globalThis.fetch | undefined;
  aiModelManifestFetch?: typeof globalThis.fetch | undefined;
  aiModelManifestUrl?: string | undefined;
  water?: WaterRepo;
  healthSync?: HealthSyncRepo;
  photoDrafts?: PhotoDraftRepo;
  healthPort?: HealthPlatformPort;
  resolveBundledPack?: ((packId: string) => Promise<{ db: SqlDatabase; filePath: string } | null>) | undefined;
  onDeletePackFile?: ((filePath: string, replacedByPath?: string) => Promise<void>) | undefined;
}
export interface UndoAction {
  label: string;
  draftEntries?: DiaryEntrySnapshot[];
  kind?: 'add' | 'move' | 'update' | 'delete' | 'copy' | 'water';
  date?: string;
  meal?: string;
  /** Captured lifecycle generation so expired receipts cannot mutate post-replace state. */
  generation?: number;
  run: () => Promise<void>;
  /** Best-effort external effects (e.g. Health sync) queued after local commit & invalidation. */
  afterCommit?: () => Promise<void>;
}

export function canUndoMealAdd(undo: UndoAction | null | undefined, date: string, meal: string): boolean {
  return Boolean(undo && undo.kind === 'add' && undo.date === date && undo.meal === meal);
}

const preferencesSchema = z.strictObject({
  onboardingCompleted: z.boolean().default(false), ageConfirmed18Plus: z.boolean().default(false),
  energyUnit: z.enum(['kcal', 'kJ']).default('kcal'), weightUnit: z.enum(['kg', 'lb']).default('kg'),
  mealSections: z.array(z.string().trim().min(1)).min(1).default(() => [...MEALS]),
  allowLiveOffLookup: z.boolean().default(false), allowAIProductSearch: z.boolean().default(false),
  aiModel: z.string().trim().min(1).default(DEFAULT_AI_MODEL),
  aiModelPinnedByUser: z.boolean().default(false),
  aiConsentAccepted: z.boolean().default(false),
  leadMetric: z.enum(['calories', 'protein', 'fiber', 'water']).default('calories'),
  healthNutritionWriteEnabled: z.boolean().default(false),
  healthWeightReadEnabled: z.boolean().default(false),
  packCatalogUrl: z.string().trim().min(1).nullable().default(null),
  dismissedBundledPackIds: z.array(z.string().trim().min(1)).default([]),
});
export type AppPreferences = z.infer<typeof preferencesSchema>;
export type BatchServingAmount = { mode: 'grams'; grams: number } | { mode: 'fraction'; fraction: number };
export type TodaySuggestion = { kind: 'saved_meal'; id: string; name: string; savedMeal: MealTemplate }
  | { kind: 'food'; id: string; name: string; food: FoodRecord };

/** Starter Mifflin–St Jeor preview shared by Onboarding and Settings.
 * Product policy: 1,500 kcal/day floor, 1% current body weight/week cap,
 * and 7,700 kcal/kg for the estimated adjustment; manual goals remain available.
 * These are explicit starter defaults, not personalized clinical guidance.
 */
export function estimateTargetPreview(input: TargetInputs) {
  return estimateDailyTarget(input, {
    minimumKcal: 1500, maxWeeklyRateKg: input.weightKg * 0.01, kcalPerKg: 7700,
    rationale: 'Starter Settings estimate: 1500 kcal floor and 1% body weight per week cap.',
    source: 'OpenCalorieTracker Doop Settings · estimate product policy; equation: https://pubmed.ncbi.nlm.nih.gov/2305711/',
  });
}

async function readPreferences(db: SqlDatabase): Promise<AppPreferences> {
  const keys = Object.keys(preferencesSchema.shape);
  const rows = await db.getAllAsync<{ key: string; value_json: string }>(
    `SELECT key,value_json FROM preferences WHERE key IN (${keys.map(() => '?').join(',')})`, ...keys);
  const values: Record<string, unknown> = Object.fromEntries(
    rows.filter(row => row.key in preferencesSchema.shape).map(row => [row.key, JSON.parse(row.value_json)]),
  );
  // Conservative upgrade migration: older databases stored `aiModel` without `aiModelPinnedByUser`.
  // Preserve any non-retired legacy selection where user intent is ambiguous.
  if (
    typeof values.aiModel === 'string'
    && !('aiModelPinnedByUser' in values)
    && !LEGACY_RETIRED_AI_MODELS.has(values.aiModel)
  ) {
    values.aiModelPinnedByUser = true;
  }
  const parsed = preferencesSchema.parse(values);
  return LEGACY_RETIRED_AI_MODELS.has(parsed.aiModel)
    ? { ...parsed, aiModel: DEFAULT_AI_MODEL, aiModelPinnedByUser: false }
    : parsed;
}
async function writePreferences(db: SqlDatabase, patch: Partial<AppPreferences>) {
  const preferences = preferencesSchema.parse({ ...await readPreferences(db), ...patch });
  const now = new Date().toISOString();
  const rows = Object.entries(preferences);
  await db.runAsync(`INSERT INTO preferences(key,value_json,updated_at) VALUES ${rows.map(() => '(?,?,?)').join(',')}
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at
    WHERE preferences.value_json <> excluded.value_json`,
  ...rows.flatMap(([key, value]) => [key, JSON.stringify(value), now]));
  return preferences;
}

export type ResourceScope = 'diary' | 'goals' | 'weight' | 'library' | 'batches' | 'packs'
  | 'preferences' | 'water' | 'photos' | 'health' | 'ai';

/** No platform imports: the same controller runs against Expo and real Node SQLite. */
export class AppController {
  readonly deps: ControllerDependencies;
  private listeners = new Set<() => void>();
  private revision = 0;
  private fullRefresh = 0;
  private latestAdd: { previousRevision: number; entries: DiaryEntrySnapshot[] } | null = null;
  private readonly revisions = new Map<ResourceScope, number>();
  private foodCounts = new Map<string, number>();
  private readonly barcodeResolver: BarcodeResolver;
  private readonly credentials: CredentialStore;
  private readonly water: WaterRepo;
  private readonly photoDrafts: PhotoDraftRepo;
  private readonly healthPort: HealthPlatformPort;
  private readonly healthEngine: HealthSyncEngine;
  private activeDraft: { turns: DraftTurn[]; before: MealDraftProposal | null; proposal: MealDraftProposal; meal: string; date: string; imageDataUrl?: string; sourcePhotoDraftId?: string } | null = null;
  private draftGeneration = 0;
  private credentialGeneration = 0;
  private manualCredentialGeneration = 0;
  private pendingCredentialMutations = 0;
  private packOpChains = new Map<string, Promise<unknown>>();
  private dataResetGeneration = 0;
  private dataResetListeners = new Set<() => void>();
  private aiConsentGeneration = 0;
  private credentialAbortController = new AbortController();
  private aiRequestAbortController = new AbortController();
  private productSearchAbortController = new AbortController();
  private readonly searchOpenFoodFacts = createOpenFoodFactsSearch();
  private modelDiscoveryAbortController = new AbortController();
  private credentialOpChain: Promise<void> = Promise.resolve();
  private oauthConnectAttempt = 0;
  private activeOAuthCancel: (() => void) | null = null;
  private activeOAuthCallbackCancel: (() => void) | null = null;
  private confirmingDraft: Promise<DiaryEntrySnapshot[]> | null = null;
  private refreshingOAuth: { gen: number; consentGen: number; resetGen: number; promise: Promise<string | null> } | null = null;
  private static readonly AI_MODEL_MANIFEST_TTL_MS = 6 * 60 * 60 * 1000;
  private modelFetchAttempt = 0;
  private availableModelsCache: { gen: number; models: AIModelOption[]; manifest: AIModelManifest; expiresAtMs: number; manifestNeedsRefresh: boolean } | null = null;
  private confirmedEmptyCatalogGen: number | null = null;
  private modelsCatalogState: { gen: number; status: AIModelsCatalogState; error: string | null } | null = null;
  private fetchingModels: { gen: number; requestId: number; promise: Promise<AIModelOption[]> } | null = null;
  private aiModelManifestCache: { manifest: AIModelManifest; fetchedAtMs: number; expiresAtMs: number } | null = null;
  private aiModelManifestDirty = false;
  private entryHealthChains = new Map<string, Promise<void>>();
  private activeDiaryOps = new Set<Promise<void>>();
  private closed = false;
  private resetDepth = 0;
  private isLifecycleCurrent(gen: number): boolean {
    return !this.closed && this.resetDepth === 0 && gen === this.dataResetGeneration;
  }
  private trackDiaryOp<T>(run: (gen: number) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Controller is closed'));
    const gen = this.dataResetGeneration;
    const op = run(gen);
    const tracked = op.then(() => undefined, () => undefined).finally(() => {
      this.activeDiaryOps.delete(tracked);
    });
    this.activeDiaryOps.add(tracked);
    return op;
  }
  private async waitForActiveDiaryAndHealthOps(): Promise<void> {
    while (this.activeDiaryOps.size > 0 || this.entryHealthChains.size > 0) {
      await Promise.allSettled([...this.activeDiaryOps, ...this.entryHealthChains.values()]);
    }
  }
  private abortProductSearches() {
    this.productSearchAbortController.abort();
    this.productSearchAbortController = new AbortController();
  }
  private abortActiveAIRequests() {
    this.abortProductSearches();
    this.aiRequestAbortController.abort();
    this.aiRequestAbortController = new AbortController();
  }
  private invalidateModelDiscovery(options?: { clearCache?: boolean }) {
    this.modelFetchAttempt++;
    this.modelDiscoveryAbortController.abort();
    this.modelDiscoveryAbortController = new AbortController();
    this.fetchingModels = null;
    if (options?.clearCache) {
      this.availableModelsCache = null;
      this.confirmedEmptyCatalogGen = null;
      this.modelsCatalogState = null;
    } else if (this.modelsCatalogState?.status === 'loading') {
      const fresh = this.getFreshModelsCache(this.credentialGeneration);
      this.modelsCatalogState = fresh
        ? { gen: this.credentialGeneration, status: 'loaded', error: null }
        : this.confirmedEmptyCatalogGen === this.credentialGeneration
          ? { gen: this.credentialGeneration, status: 'empty', error: 'No compatible models were returned for this account.' }
          : null;
      this.changed('ai');
    }
  }
  private invalidateCredentials(options?: { userInitiated?: boolean }) {
    this.credentialGeneration++;
    if (options?.userInitiated !== false) this.manualCredentialGeneration++;
    this.credentialAbortController.abort();
    this.credentialAbortController = new AbortController();
    this.abortActiveAIRequests();
    this.refreshingOAuth = null;
    this.invalidateModelDiscovery({ clearCache: true });
  }
  private withPackLock<T>(packId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.packOpChains.get(packId) ?? Promise.resolve();
    const next = previous.then(run);
    const tracked = next.then(() => undefined, () => undefined).finally(() => {
      if (this.packOpChains.get(packId) === tracked) this.packOpChains.delete(packId);
    });
    this.packOpChains.set(packId, tracked);
    return next;
  }
  private async waitForActivePackOps(): Promise<void> {
    while (this.packOpChains.size > 0) {
      const pending = [...this.packOpChains.values()];
      await Promise.allSettled(pending);
    }
  }
  getDataResetGeneration(): number {
    return this.dataResetGeneration;
  }
  subscribeDataReset(listener: () => void): () => void {
    this.dataResetListeners.add(listener);
    return () => {
      this.dataResetListeners.delete(listener);
    };
  }
  private notifyDataReset(): void {
    for (const listener of this.dataResetListeners) {
      try { listener(); } catch {}
    }
  }
  private invalidateAIConsent() {
    this.aiConsentGeneration++;
    this.draftGeneration++;
    this.refreshingOAuth = null;
    this.abortActiveAIRequests();
    this.invalidateModelDiscovery();
  }
  private undoTimer: ReturnType<typeof setTimeout> | null = null;
  undoAction: UndoAction | null = null;
  constructor(deps: ControllerDependencies) {
    this.deps = deps;
    this.water = deps.water ?? new WaterRepo(deps.userDb);
    this.photoDrafts = deps.photoDrafts ?? new PhotoDraftRepo(deps.userDb);
    this.healthPort = deps.healthPort ?? createUnavailableHealthPort('web');
    this.healthEngine = new HealthSyncEngine({ port: this.healthPort,
      records: deps.healthSync ?? new HealthSyncRepo(deps.userDb), weights: deps.goals,
      isNutritionWriteEnabled: () => this.getPreferences().then(p => p.healthNutritionWriteEnabled),
      isWeightReadEnabled: () => this.getPreferences().then(p => p.healthWeightReadEnabled) });
    this.credentials = deps.credentials ?? createMemoryCredentialStore();
    this.barcodeResolver = deps.barcodeResolver ?? new BarcodeResolver({ catalog: deps.catalog,
      offCacheDb: deps.offCacheDb ?? null, getAllowLiveOffLookup: () => this.getPreferences().then(p => p.allowLiveOffLookup) });
  }
  private clearUndoTimer() {
    if (this.undoTimer !== null) {
      clearTimeout(this.undoTimer);
      this.undoTimer = null;
    }
  }
  private setUndoAction(action: UndoAction | null) {
    this.clearUndoTimer();
    if (action && action.generation === undefined) {
      action.generation = this.dataResetGeneration;
    }
    this.undoAction = action;
    if (action) {
      const timer = setTimeout(() => {
        if (this.undoAction === action) {
          this.undoTimer = null;
          this.undoAction = null;
          this.changed();
        }
      }, UNDO_TIMEOUT_MS);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      this.undoTimer = timer;
    }
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getRevision = () => this.revision;
  // Global monotonic sequence lets a reader combine dependencies with a single number.
  getResourceRevision(...scopes: ResourceScope[]) {
    let latest = this.fullRefresh;
    for (const scope of scopes) latest = Math.max(latest, this.revisions.get(scope) ?? 0);
    return latest;
  }
  private changed(...scopes: ResourceScope[]) {
    if (this.latestAdd && (scopes.includes('diary') || scopes.includes('goals'))) this.latestAdd = null;
    this.publish(scopes);
  }
  private publish(scopes: ResourceScope[], afterAction = false) {
    this.revision++;
    for (const scope of scopes) this.revisions.set(scope, this.revision);
    // Make committed data readable immediately. Let the submitting action close
    // its editor before forcing a synchronous render of every subscribed row.
    const notify = () => this.listeners.forEach(listener => listener());
    if (afterAction && this.listeners.size) setTimeout(notify, 0);
    else notify();
  }
  refresh = () => { this.latestAdd = null; this.fullRefresh = this.revision + 1; this.changed(); };
  dismissUndo = (expected?: UndoAction) => {
    if (expected !== undefined && this.undoAction !== expected) return;
    this.setUndoAction(null);
    this.changed();
  };
  async undo(expected?: UndoAction, options?: { allowExpired?: boolean }) {
    const allowExpired = Boolean(options?.allowExpired && expected);
    const action = allowExpired ? expected! : this.undoAction;
    if (!action || (!allowExpired && expected !== undefined && action !== expected)) return;
    return this.trackDiaryOp(async (gen) => {
      if (action.generation !== undefined && action.generation !== gen) return;
      const wasActive = this.undoAction === action;
      if (!allowExpired && !wasActive) return;
      // Claim the Undo action before awaiting so concurrent calls cannot execute it twice.
      if (wasActive) {
        this.setUndoAction(null);
        this.changed();
      }
      try {
        await action.run();
        if (!this.isLifecycleCurrent(gen)) return;
        if (action.kind === 'water') this.changed('water');
        else if (action.draftEntries) this.changed('diary', 'library', 'photos');
        else this.changed('diary', 'library');
      } catch (error) {
        if (wasActive && this.undoAction === null && this.isLifecycleCurrent(gen)) {
          this.setUndoAction(action);
          this.changed();
        }
        throw error;
      }
      if (this.isLifecycleCurrent(gen)) await action.afterCommit?.();
    });
  }
  async search(query: string, options: SearchOptions = {}) {
    if (options.energyUnit === undefined && !options.exactMeals && (parseCalorieQuery(query) !== null || parseNutrientIntentQuery(query) !== null)) {
      const { energyUnit } = await this.getPreferences();
      return this.deps.catalog.search(query, { ...options, energyUnit });
    }
    return this.deps.catalog.search(query, options);
  }
  async preview(food: FoodRecord, quantity: Quantity) {
    if (!food.source_pack_id && /^meal:/.test(food.id)) {
      return this.deps.catalog.userLibrary.getNutritionForQuantity(food.id, quantity, food.units);
    }
    return sumNutrients([calculateNutrition(food, quantity)]);
  }
  private occurredAtForDate(date: string): string {
    return date === localDate() ? new Date().toISOString() : new Date(`${date}T12:00:00`).toISOString();
  }
  private snapshot(input: { food: FoodRecord; quantity: Quantity; meal: string; date?: string; idempotencyKey: string }, preview: NutrientAggregate): DiaryEntrySnapshot {
    if (input.quantity.amount <= 0) throw new Error('Enter an amount greater than zero');
    if (!preview?.nutrients) throw new Error('This portion has no nutrition');
    const date = input.date ?? localDate();
    return {
      id: generateId(), idempotency_key: input.idempotencyKey, date,
      occurred_at: this.occurredAtForDate(date), time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      meal: input.meal, food: input.food, quantity: input.quantity, nutrients: preview.nutrients,
      unknown_nutrient_counts: preview.unknownCount, provenance_kind: input.food.provenance_kind,
      portion_certainty: 'stated', estimate_range: null, draft_state: 'confirmed',
    };
  }
  private async confirmEntryInTx(tx: SqlDatabase, candidate: DiaryEntrySnapshot, savedMealId?: string | null) {
    const result = await new DiaryRepo(tx).confirmInTransaction(candidate);
    if (savedMealId && result.changed) {
      const library = new LibraryRepo(tx);
      const saved = await library.getMealTemplate(savedMealId);
      if (saved) await library.upsertMealTemplate({
        ...saved,
        use_count: saved.use_count + 1,
        last_used_at: saved.last_used_at && Date.parse(saved.last_used_at) > Date.parse(result.entry.occurred_at)
          ? saved.last_used_at : result.entry.occurred_at,
      });
    }
    return result;
  }
  private withCredentialLock<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.credentialOpChain.then(operation, operation);
    this.credentialOpChain = next.then(() => undefined, () => undefined);
    return next;
  }
  private enqueueEntryHealthSync<T>(
    entryId: string,
    operation: (canCommit: () => boolean) => Promise<T>,
    expectedGen: number,
  ): Promise<T> {
    if (!this.isLifecycleCurrent(expectedGen)) return Promise.resolve(undefined as T);
    const previous = this.entryHealthChains.get(entryId) ?? Promise.resolve();
    const runIfCurrent = () => {
      if (!this.isLifecycleCurrent(expectedGen)) return Promise.resolve(undefined as T);
      return operation(() => this.isLifecycleCurrent(expectedGen));
    };
    const next = previous.then(runIfCurrent, runIfCurrent);
    const cleanup = next.then(
      () => { if (this.entryHealthChains.get(entryId) === cleanup) this.entryHealthChains.delete(entryId); },
      () => { if (this.entryHealthChains.get(entryId) === cleanup) this.entryHealthChains.delete(entryId); },
    );
    this.entryHealthChains.set(entryId, cleanup);
    return next;
  }
  private flushPendingHealthDeletes(): Promise<number> {
    return this.trackDiaryOp(gen =>
      this.healthEngine.flushPendingDeletes((entryId, run) =>
        this.enqueueEntryHealthSync(entryId, async (canCommit) => {
          if (!canCommit() || await this.deps.diary.getEntry(entryId)) return { synced: false };
          return run(canCommit);
        }, gen),
      ),
    );
  }
  private async added(result: { entry: DiaryEntrySnapshot; changed: boolean }, expectedGen: number) {
    if (!result.changed || !this.isLifecycleCurrent(expectedGen)) return result.entry;
    const { entry } = result;
    this.setUndoAction({
      label: `Added to ${entry.meal}`,
      kind: 'add',
      date: entry.date,
      meal: entry.meal,
      run: async () => {
        await this.deps.diary.deleteEntry(entry.id);
      },
      afterCommit: async () => {
        await this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryDeleted(entry.id, canCommit), expectedGen);
      },
    });
    this.publishAdd([entry]);
    await this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryConfirmed(entry, canCommit), expectedGen);
    return entry;
  }
  async confirm(input: { food: FoodRecord; quantity: Quantity; meal: string; date?: string; idempotencyKey: string }) {
    return this.trackDiaryOp(async (gen) => {
      const isComposite = !input.food.source_pack_id && /^meal:/.test(input.food.id);
      let resolvedFood = input.food;
      let preview: NutrientAggregate | null;
      if (isComposite) {
        const resolved = await this.deps.catalog.userLibrary.resolveForQuantity(input.food.id, input.quantity, input.food.units);
        if (!resolved) throw new Error('This portion has no nutrition');
        resolvedFood = resolved.food;
        preview = resolved.aggregate;
      } else {
        preview = await this.preview(input.food, input.quantity);
      }
      if (!preview) throw new Error('This portion has no nutrition');
      const candidate = this.snapshot({ ...input, food: resolvedFood }, preview);
      const savedMealId = !resolvedFood.source_pack_id && resolvedFood.id.startsWith('meal:') ? resolvedFood.id.slice(5) : null;
      if (savedMealId) {
        const confirmed = await this.deps.userDb.withTransactionAsync(tx => this.confirmEntryInTx(tx, candidate, savedMealId));
        return this.added(confirmed, gen);
      }
      return this.added(await this.deps.diary.confirmEntryWithStatus(candidate), gen);
    });
  }
  async confirmToMeals(input: {
    food: FoodRecord;
    quantity: Quantity;
    meals: readonly string[];
    date?: string;
    idempotencyKeys?: readonly string[];
  }): Promise<DiaryEntrySnapshot[]> {
    return this.trackDiaryOp(async (gen) => {
      const mealKeys = new Map<string, string | undefined>();
      for (let index = 0; index < input.meals.length; index++) {
        const meal = input.meals[index]?.trim() ?? '';
        if (!meal) continue;
        const explicitKey = input.idempotencyKeys?.[index]?.trim() || undefined;
        if (mealKeys.has(meal)) {
          const priorKey = mealKeys.get(meal);
          if (explicitKey && priorKey && explicitKey !== priorKey) {
            throw new Error(`Conflicting idempotency keys for ${meal}`);
          }
          if (explicitKey && !priorKey) {
            mealKeys.set(meal, explicitKey);
          }
          continue;
        }
        mealKeys.set(meal, explicitKey);
      }
      const targets: { meal: string; idempotencyKey: string }[] = [];
      const seenKeys = new Set<string>();
      for (const [meal, explicitKey] of mealKeys.entries()) {
        const key = explicitKey ?? generateId();
        if (seenKeys.has(key)) {
          throw new Error('Each meal requires a unique idempotency key');
        }
        seenKeys.add(key);
        targets.push({ meal, idempotencyKey: key });
      }
      if (targets.length === 0) throw new Error('Select at least one meal');
      const isComposite = !input.food.source_pack_id && /^meal:/.test(input.food.id);
      let resolvedFood = input.food;
      let preview: NutrientAggregate | null;
      if (isComposite) {
        const resolved = await this.deps.catalog.userLibrary.resolveForQuantity(input.food.id, input.quantity, input.food.units);
        if (!resolved) throw new Error('This portion has no nutrition');
        resolvedFood = resolved.food;
        preview = resolved.aggregate;
      } else {
        preview = await this.preview(input.food, input.quantity);
      }
      if (!preview) throw new Error('This portion has no nutrition');
      const savedMealId = !resolvedFood.source_pack_id && resolvedFood.id.startsWith('meal:') ? resolvedFood.id.slice(5) : null;
      const candidates = targets.map(target =>
        this.snapshot(
          {
            food: resolvedFood,
            quantity: input.quantity,
            meal: target.meal,
            ...(input.date ? { date: input.date } : {}),
            idempotencyKey: target.idempotencyKey,
          },
          preview,
        ),
      );
      const sqlStart = process.env.EXPO_PUBLIC_PROFILE_INTERACTIONS === '1' ? performance.now() : 0;
      const results = await this.deps.userDb.withTransactionAsync(async tx => {
        const confirmed: { entry: DiaryEntrySnapshot; changed: boolean }[] = [];
        for (const candidate of candidates) {
          const res = await this.confirmEntryInTx(tx, candidate, savedMealId);
          if (res.entry.meal !== candidate.meal || res.entry.date !== candidate.date) {
            throw new Error('Idempotency key already belongs to a different meal or date');
          }
          confirmed.push(res);
        }
        return confirmed;
      });
      if (process.env.EXPO_PUBLIC_PROFILE_INTERACTIONS === '1') console.log(`[interaction] save-transaction ${(performance.now() - sqlStart).toFixed(1)}ms`);
      const addedEntries = results.filter(result => result.changed).map(result => result.entry);
      if (addedEntries.length > 0 && this.isLifecycleCurrent(gen)) {
        const addedMeals = addedEntries.map(entry => entry.meal);
        const label =
          addedMeals.length === 1
            ? `Added to ${addedMeals[0]}`
            : addedMeals.length === 2
              ? `Added to ${addedMeals[0]} & ${addedMeals[1]}`
              : `Added to ${addedMeals.length} meals`;
        const addedIds = addedEntries.map(entry => entry.id);
        this.setUndoAction({
          label,
          kind: 'add',
          ...(addedEntries[0]?.date ? { date: addedEntries[0].date } : {}),
          ...(addedMeals.length === 1 && addedMeals[0] ? { meal: addedMeals[0] } : {}),
          run: async () => {
            await this.deps.userDb.withTransactionAsync(async tx => {
              const diary = new DiaryRepo(tx);
              for (const id of addedIds) {
                await diary.deleteEntry(id);
              }
            });
          },
          afterCommit: async () => {
            await Promise.all(
              addedIds.map(id => this.enqueueEntryHealthSync(id, canCommit => this.healthEngine.syncEntryDeleted(id, canCommit), gen)),
            );
          },
        });
        // Queue before notifying so an immediate Undo always follows the write.
        // HealthSyncEngine contains platform errors. The local transaction is final.
        for (const entry of addedEntries) {
          void this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryConfirmed(entry, canCommit), gen);
        }
        this.publishAdd(addedEntries, true);
      }
      return results.map(result => result.entry);
    });
  }
  getPreferences() { return readPreferences(this.deps.userDb); }
  async addWater(amountMl: number, date = localDate()): Promise<WaterLog> {
    if (!Number.isFinite(amountMl) || amountMl <= 0) throw new Error('Enter an amount greater than zero');
    isoDateSchema.parse(date);
    const log = await this.water.addWaterLog({ id: generateId(), date, occurred_at: new Date().toISOString(), amount_ml: amountMl });
    this.setUndoAction({ label: `Added ${amountMl} ml water`, kind: 'water', run: async () => { await this.water.deleteWaterLog(log.id); } });
    this.changed('water'); return log;
  }
  async deleteWaterLog(id: string): Promise<WaterLog | null> {
    const log = await this.water.deleteWaterLog(id);
    if (log) this.setUndoAction({ label: 'Water entry removed', kind: 'water', run: async () => { await this.water.addWaterLog(log); } });
    this.changed('water'); return log;
  }
  async clearWaterLogs(date = localDate()): Promise<WaterLog[]> {
    isoDateSchema.parse(date);
    const removed = await this.deps.userDb.withTransactionAsync(async tx => {
      const repo = new WaterRepo(tx);
      const logs = await repo.listWaterLogs(date);
      for (const log of logs) await repo.deleteWaterLog(log.id);
      return logs;
    });
    if (removed.length) {
      this.setUndoAction({
        label: removed.length === 1 ? 'Water entry removed' : `Cleared ${removed.length} water entries`,
        kind: 'water',
        run: async () => {
          await this.deps.userDb.withTransactionAsync(async tx => {
            const repo = new WaterRepo(tx);
            for (const log of removed) await repo.addWaterLog(log);
          });
        },
      });
    }
    this.changed('water');
    return removed;
  }
  async getDailyWater(date = localDate()): Promise<{ totalMl: number; logs: WaterLog[] }> {
    const logs = await this.water.listWaterLogs(date);
    return { totalMl: logs.reduce((total, log) => total + log.amount_ml, 0), logs };
  }
  async saveOfflinePhotoDraft(input: { meal: string; note?: string; imageDataUrl: string; date?: string }): Promise<OfflinePhotoDraft> {
    const draft = await this.photoDrafts.saveDraft({ id: generateId(), date: input.date ?? localDate(), meal: input.meal,
      note: input.note ?? '', image_data_url: input.imageDataUrl, created_at: new Date().toISOString() });
    this.changed('photos'); return draft;
  }
  listOfflinePhotoDrafts(): Promise<OfflinePhotoDraft[]> { return this.photoDrafts.listDrafts(); }
  async deleteOfflinePhotoDraft(id: string): Promise<OfflinePhotoDraft | null> {
    const draft = await this.photoDrafts.deleteDraft(id); this.changed('photos'); return draft;
  }
  async getHealthStatus(): Promise<{ capability: HealthCapability; permissions: HealthPermissionsState; nutritionWriteEnabled: boolean; weightReadEnabled: boolean }> {
    const preferences = await this.getPreferences();
    return { capability: this.healthPort.getCapability(), permissions: await this.healthPort.getPermissions(),
      nutritionWriteEnabled: preferences.healthNutritionWriteEnabled, weightReadEnabled: preferences.healthWeightReadEnabled };
  }
  async requestHealthPermissions(scopes: HealthPermissionScope[]): Promise<HealthPermissionsState> {
    const permissions = await this.healthPort.requestPermissions(scopes);
    if (permissions.nutritionWrite) await this.flushPendingHealthDeletes();
    this.changed('health'); return permissions;
  }
  async syncWeightFromHealth(sinceIsoDate?: string): Promise<HealthWeightImportResult> {
    await this.flushPendingHealthDeletes();
    const result = await this.healthEngine.importWeightSamples(sinceIsoDate);
    if (result.imported > 0) this.changed('weight');
    return result;
  }
  async updatePreferences(patch: Partial<AppPreferences>) {
    const normalizedPatch = patch.packCatalogUrl !== undefined && patch.packCatalogUrl !== null
      ? { ...patch, packCatalogUrl: normalizeCatalogUrl(patch.packCatalogUrl) }
      : patch;
    if (normalizedPatch.aiConsentAccepted === false) {
      this.invalidateAIConsent();
    } else if (normalizedPatch.allowAIProductSearch === false) {
      this.abortProductSearches();
    }
    const value = await this.deps.userDb.withTransactionAsync(tx => writePreferences(tx, normalizedPatch));
    if (normalizedPatch.healthNutritionWriteEnabled) await this.flushPendingHealthDeletes();
    this.changed('preferences'); return value;
  }
  async completeOnboarding(input: { ageConfirmed18Plus: true; goal: Omit<GoalPeriod, 'id' | 'effective_from_date'>; energyUnit?: AppPreferences['energyUnit']; weightUnit?: AppPreferences['weightUnit'] }) {
    if (input.ageConfirmed18Plus !== true) throw new Error('You must confirm you are 18 or older');
    const preferences = await this.deps.userDb.withTransactionAsync(async tx => {
      const goals = new GoalsRepo(tx);
      const date = localDate();
      const existing = (await goals.listGoalPeriods()).find(goal => goal.effective_from_date === date);
      await goals.upsertGoalPeriod({ ...input.goal, id: existing?.id ?? generateId(), effective_from_date: date });
      return writePreferences(tx, { onboardingCompleted: true, ageConfirmed18Plus: true,
        ...(input.energyUnit === undefined ? {} : { energyUnit: input.energyUnit }),
        ...(input.weightUnit === undefined ? {} : { weightUnit: input.weightUnit }) });
    });
    this.changed('preferences', 'goals'); return preferences;
  }
  estimateTargetPreview(input: TargetInputs) { return estimateTargetPreview(input); }
  listMealTemplates() { return this.deps.library.listMealTemplates(); }
  getMealTemplate(id: string) { return this.deps.library.getMealTemplate(id); }
  async saveMealTemplate(input: {
    id?: string; name: string; ingredients: RecipeIngredient[]; cooked_weight_g?: number | null;
    servings_count?: number | null; notes?: string | null; pinned?: boolean;
  }) {
    const ingredients = input.ingredients.map(({ food, quantity }) => ({ food, quantity }));
    calculateRecipeTotal(ingredients);
    const meal = await this.deps.userDb.withTransactionAsync(async tx => {
      const library = new LibraryRepo(tx);
      const previous = input.id ? await library.getMealTemplate(input.id) : null;
      if (input.id && !previous) throw new Error('Saved meal not found');
      return library.upsertMealTemplate({
        id: input.id ?? generateId(), name: input.name, ingredients, version: (previous?.version ?? 0) + 1,
        cooked_weight_g: input.cooked_weight_g ?? null, servings_count: input.servings_count ?? null, notes: input.notes?.trim() || null,
        pinned: input.pinned ?? previous?.pinned ?? false,
        use_count: previous?.use_count ?? 0, last_used_at: previous?.last_used_at ?? null,
      });
    });
    this.changed('library'); return meal;
  }
  async setMealTemplatePinned(id: string, pinned: boolean) {
    const meal = await this.deps.userDb.withTransactionAsync(async tx => {
      const library = new LibraryRepo(tx); const old = await library.getMealTemplate(id);
      if (!old) throw new Error('Saved meal not found');
      return library.upsertMealTemplate({ ...old, pinned });
    });
    this.changed('library'); return meal;
  }
  async deleteMealTemplate(id: string) {
    await this.deps.library.deleteMealTemplate(id);
    this.changed('library');
  }
  async toggleFoodPin(food: FoodRecord, pinned: boolean) {
    if (!food.source_pack_id && food.id.startsWith('meal:')) {
      await this.setMealTemplatePinned(food.id.slice(5), pinned);
      return;
    }
    const key = foodKey(food);
    await this.deps.userDb.withTransactionAsync(async tx => {
      const [records, pins] = await Promise.all([
        tx.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryPinnedFoods'),
        tx.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryVisualPins'),
      ]);
      const foods: FoodRecord[] = records ? JSON.parse(records.value_json) : [];
      const nextFoods = foods.filter(item => foodKey(item) !== key);
      if (pinned) nextFoods.push(food);
      const ids: string[] = pins ? JSON.parse(pins.value_json) : [];
      const nextIds = ids.filter(id => id !== key);
      if (pinned) nextIds.push(key);
      const now = new Date().toISOString();
      await tx.runAsync('INSERT INTO preferences(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at', 'libraryPinnedFoods', JSON.stringify(nextFoods), now);
      await tx.runAsync('INSERT INTO preferences(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at', 'libraryVisualPins', JSON.stringify(nextIds), now);
    });
    this.changed('library');
  }
  logMealTemplate(savedMealId: string, meal: string, idempotencyKey: string): Promise<DiaryEntrySnapshot>;
  logMealTemplate(savedMealId: string, meal: string, date: string | undefined, idempotencyKey: string): Promise<DiaryEntrySnapshot>;
  async logMealTemplate(savedMealId: string, meal: string, dateOrKey: string | undefined, key?: string) {
    return this.trackDiaryOp(async (gen) => {
      const date = key === undefined ? undefined : dateOrKey;
      const idempotencyKey = key ?? dateOrKey;
      if (idempotencyKey === undefined) throw new Error('An idempotency key is required');
      const entry = await this.deps.userDb.withTransactionAsync(async tx => {
        const library = new LibraryRepo(tx); const saved = await library.getMealTemplate(savedMealId);
        if (!saved) throw new Error('Saved meal not found');
        const adapter = new UserLibraryAdapter(tx); const id = `meal:${savedMealId}`;
        const quantity = { amount: 1, unit: 'serving' };
        const resolved = await adapter.resolveForQuantity(id, quantity);
        if (!resolved) throw new Error('Saved meal not found');
        const candidate = this.snapshot({ food: resolved.food, quantity, meal, ...(date === undefined ? {} : { date }), idempotencyKey }, resolved.aggregate);
        return this.confirmEntryInTx(tx, candidate, savedMealId);
      });
      return this.added(entry, gen);
    });
  }
  async getTodaySuggestions(limit = 3): Promise<TodaySuggestion[]> {
    if (!Number.isInteger(limit) || limit < 0) throw new Error('Suggestion limit must be a nonnegative integer');
    if (limit === 0) return [];
    const meals = await this.deps.library.listMealTemplates(limit);
    if (meals.length) return meals.map(savedMeal => ({ kind: 'saved_meal', id: savedMeal.id, name: savedMeal.name, savedMeal }));
    const custom = await this.deps.library.listCustomFoods(limit);
    const foods = await this.deps.catalog.resolveLibraryFoods(custom, [], [], []);
    if (foods.length < limit) {
      // Fetch popularity-ordered eligible meal foods directly (zero FTS, fair round-robin across packs).
      const mealFoods = await this.deps.catalog.listSampleFoods(limit - foods.length, { mealOnly: true });
      foods.push(...mealFoods.slice(0, limit - foods.length));
    }
    return foods.map(food => ({ kind: 'food', id: food.id, name: food.name, food }));
  }
  async getLearnedPortions(food: FoodRecord) {
    return (await this.deps.library.listLearnedPortions(foodKey(food))).slice(0, 3)
      .map(({ amount, unit, use_count, last_used_at }) => ({ amount, unit, useCount: use_count, lastUsedAt: last_used_at }));
  }
  async savePersonalUnit(food: FoodRecord, unit: FoodUnit, global = false) {
    if (global) {
      await this.deps.userDb.withTransactionAsync(async tx => {
        const library = new LibraryRepo(tx);
        await library.upsertUserFoodUnit(foodKey(food), unit);
        await library.upsertUserFoodUnit(GLOBAL_FOOD_UNITS_KEY, unit);
      });
    } else await this.deps.library.upsertUserFoodUnit(foodKey(food), unit);
    this.changed('library');
  }
  async deletePersonalUnit(food: FoodRecord, label: string) {
    await this.deps.library.deleteUserFoodUnit(foodKey(food), label); this.changed('library');
  }
  async renameMealTemplate(id: string, name: string) {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Enter a meal name before saving.');
    const { previous, updated } = await this.deps.userDb.withTransactionAsync(async tx => {
      const library = new LibraryRepo(tx);
      const previous = await library.getMealTemplate(id);
      if (!previous) throw new Error('Saved meal not found');
      const updated = previous.name === trimmed ? previous
        : await library.upsertMealTemplate({ ...previous, name: trimmed, version: previous.version + 1 });
      return { previous, updated };
    });
    if (previous.name === trimmed) return previous;
    this.setUndoAction({
      label: 'Edited Name',
      kind: 'update',
      run: () => this.deps.userDb.withTransactionAsync(async tx => {
        const library = new LibraryRepo(tx);
        const current = await library.getMealTemplate(id);
        if (current?.name === updated.name) {
          await library.upsertMealTemplate({ ...current, name: previous.name, version: current.version + 1 });
        }
      }),
    });
    this.changed('library');
    return updated;
  }
  previewRecipeTotals(ingredients: RecipeIngredient[]) { return calculateRecipeTotal(ingredients); }
  listBatches(recipeId: string) { return this.deps.library.listRecipeBatches(recipeId); }
  getBatch(batchId: string) { return this.deps.library.getRecipeBatch(batchId); }
  async cookBatch(input: { recipeId: string; ingredients?: RecipeIngredient[]; cooked_weight_g: number | null; servings_count: number | null; notes?: string | null }) {
    const batch = await this.deps.userDb.withTransactionAsync(async tx => {
      const library = new LibraryRepo(tx); const recipe = await library.getMealTemplate(input.recipeId);
      if (!recipe) throw new Error('Saved meal not found');
      return library.upsertRecipeBatch({ id: generateId(), recipe_id: recipe.id, recipe_version: recipe.version,
        created_at: new Date().toISOString(), ingredients: input.ingredients ?? recipe.ingredients,
        cooked_weight_g: input.cooked_weight_g, servings_count: input.servings_count, notes: input.notes === undefined ? recipe.notes : input.notes });
    });
    this.changed('batches'); return batch;
  }
  previewBatchServing(batch: RecipeBatch, amount: BatchServingAmount) { return calculateBatchServing(batch, amount); }
  async logBatchServing(input: { batch: RecipeBatch; recipeName: string; amount: BatchServingAmount; meal: string; date?: string; idempotencyKey: string }) {
    return this.trackDiaryOp(async (gen) => {
      const total = this.previewRecipeTotals(input.batch.ingredients);
      const food = foodRecordSchema.parse({ id: `batch:${input.batch.id}`, name: input.recipeName,
        prep_state: 'prepared', basis: 'per_serving', serving_g: input.batch.cooked_weight_g,
        nutrients: total.nutrients, provenance_kind: 'recipe_batch', source_id: input.batch.id, source_version: String(input.batch.recipe_version) });
      const quantity = input.amount.mode === 'grams' ? { amount: input.amount.grams, unit: 'g' } : { amount: input.amount.fraction, unit: 'serving' };
      const entry = this.snapshot({ ...input, food, quantity }, this.previewBatchServing(input.batch, input.amount));
      const confirmed = await this.deps.userDb.withTransactionAsync(tx => this.confirmEntryInTx(tx, entry, input.batch.recipe_id));
      return this.added(confirmed, gen);
    });
  }
  async deleteEntry(id: string) {
    return this.trackDiaryOp(async (gen) => {
      const snapshot = await this.deps.diary.deleteEntry(id);
      if (!this.isLifecycleCurrent(gen)) return snapshot;
      if (snapshot) {
        this.setUndoAction({ label: 'Entry deleted', kind: 'delete', run: async () => {
          await this.deps.diary.restoreEntry(snapshot);
        }, afterCommit: async () => {
          await this.enqueueEntryHealthSync(snapshot.id, canCommit => this.healthEngine.syncEntryConfirmed(snapshot, canCommit), gen);
        } });
        this.changed('diary');
        await this.enqueueEntryHealthSync(id, canCommit => this.healthEngine.syncEntryDeleted(id, canCommit), gen);
      } else {
        this.changed('diary');
      }
      return snapshot;
    });
  }
  async moveEntry(entry: DiaryEntrySnapshot, meal: string) {
    await this.moveEntries([entry.id], entry.date, meal);
  }
  private async copyResolvedEntries(
    select: (diary: DiaryRepo) => Promise<DiaryEntrySnapshot[]>,
    toDate: string,
    toMeal?: string,
  ): Promise<DiaryEntrySnapshot[]> {
    return this.trackDiaryOp(async (gen) => {
      isoDateSchema.parse(toDate);
      const copies = await this.deps.userDb.withTransactionAsync(async tx => {
        const diary = new DiaryRepo(tx);
        const selected = await select(diary);
        const created: DiaryEntrySnapshot[] = [];
        for (const entry of selected) {
          if (entry.draft_state !== 'confirmed') continue;
          created.push(await diary.confirmEntry({
            ...entry,
            id: generateId(),
            idempotency_key: generateId(),
            date: toDate,
            meal: toMeal ?? entry.meal,
            occurred_at: this.occurredAtForDate(toDate),
          }));
        }
        return created;
      });
      if (!this.isLifecycleCurrent(gen)) return copies;
      if (copies.length) {
        this.setUndoAction({
          label: toMeal ? `Copied to ${toMeal}` : `Copied ${copies.length} ${copies.length === 1 ? 'entry' : 'entries'}`,
          kind: 'copy',
          run: async () => {
            await this.deps.userDb.withTransactionAsync(async tx => {
              const diary = new DiaryRepo(tx);
              for (const entry of copies) await diary.deleteEntry(entry.id);
            });
          },
          afterCommit: async () => {
            await Promise.all(
              copies.map(entry => this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryDeleted(entry.id, canCommit), gen)),
            );
          },
        });
        this.changed('diary', 'library');
        await Promise.all(
          copies.map(entry => this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryConfirmed(entry, canCommit), gen)),
        );
      } else {
        this.changed('diary');
      }
      return copies;
    });
  }
  async copyEntries(ids: string[], toDate: string, toMeal?: string) {
    return this.copyResolvedEntries(async diary => {
      const found: DiaryEntrySnapshot[] = [];
      for (const id of new Set(ids)) {
        const entry = await diary.getEntry(id);
        if (entry) found.push(entry);
      }
      return found;
    }, toDate, toMeal);
  }
  async getWeekSummary(endDate = localDate()) {
    isoDateSchema.parse(endDate);
    return this.getCalendarSummary(shiftDate(endDate, -6), endDate);
  }
  async getCalendarSummary(start: string, end: string) {
    const [days, goals] = await Promise.all([
      this.deps.diary.listDailyTotals(start, end), this.deps.goals.listGoalPeriods(),
    ]);
    const count = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
    return this.buildDailySeries(start, count, days, goals).map(({ date, completeness, kcal, targetKcal, entryCount }) => ({
      date, completeness, kcal: entryCount ? kcal : null, entryCount, targetKcal,
    }));
  }
  async copyMeal(fromDate: string, fromMeal: string, toDate: string, toMeal: string) {
    isoDateSchema.parse(fromDate);
    return this.copyResolvedEntries(async diary => {
      const day = await diary.getDiaryDay(fromDate);
      return (day?.entries ?? []).filter(entry => entry.meal === fromMeal);
    }, toDate, toMeal);
  }
  async deleteEntries(ids: string[]) {
    return this.trackDiaryOp(async (gen) => {
      const snapshots = await this.deps.userDb.withTransactionAsync(async tx => {
        const diary = new DiaryRepo(tx); const deleted: DiaryEntrySnapshot[] = [];
        for (const id of new Set(ids)) { const entry = await diary.deleteEntry(id); if (entry) deleted.push(entry); }
        return deleted;
      });
      if (!this.isLifecycleCurrent(gen)) return snapshots;
      if (snapshots.length) {
        let restored: DiaryEntrySnapshot[] = [];
        this.setUndoAction({ label: 'Entries deleted', kind: 'delete', run: async () => {
          restored = await this.deps.userDb.withTransactionAsync(async tx => {
            const diary = new DiaryRepo(tx); const entries: DiaryEntrySnapshot[] = [];
            for (const snapshot of snapshots) entries.push(await diary.restoreEntry(snapshot));
            return entries;
          });
        }, afterCommit: async () => {
          await Promise.all(
            restored.map(entry => this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryConfirmed(entry, canCommit), gen)),
          );
        } });
        this.changed('diary');
        await Promise.all(
          snapshots.map(snapshot => this.enqueueEntryHealthSync(snapshot.id, canCommit => this.healthEngine.syncEntryDeleted(snapshot.id, canCommit), gen)),
        );
      } else {
        this.changed('diary');
      }
      return snapshots;
    });
  }
  async moveEntries(ids: string[], toDate: string, toMeal: string) {
    return this.trackDiaryOp(async (gen) => {
      isoDateSchema.parse(toDate);
      const result = await this.deps.userDb.withTransactionAsync(async tx => {
        const diary = new DiaryRepo(tx); const originals: DiaryEntrySnapshot[] = []; const moved: DiaryEntrySnapshot[] = [];
        for (const id of new Set(ids)) {
          const entry = await diary.getEntry(id); if (!entry) throw new Error('Diary entry not found');
          originals.push(entry); moved.push(await diary.moveEntry(id, toDate, toMeal));
        }
        return { originals, moved };
      });
      if (!this.isLifecycleCurrent(gen)) return result.moved;
      if (result.originals.length) {
        this.setUndoAction({
          label: result.originals.length === 1
            ? `Moved ${result.originals[0]!.food.name} to ${toMeal}`
            : `Moved ${result.originals.length} entries to ${toMeal}`,
          kind: 'move',
          run: async () => {
            await this.deps.userDb.withTransactionAsync(async tx => {
              const diary = new DiaryRepo(tx); for (const entry of result.originals) await diary.updateEntry(entry);
            });
          },
          afterCommit: async () => {
            await Promise.all(
              result.originals.map(entry => this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryConfirmed(entry, canCommit), gen)),
            );
          },
        });
        this.changed('diary');
        await Promise.all(
          result.moved.map(entry => this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryConfirmed(entry, canCommit), gen)),
        );
      } else {
        this.changed('diary');
      }
      return result.moved;
    });
  }
  async updateEntryQuantity(entry: DiaryEntrySnapshot, newQuantity: Quantity) {
    return this.trackDiaryOp(async (gen) => {
      if (newQuantity.amount <= 0) throw new Error('Enter an amount greater than zero');
      const { original, updated } = await this.deps.userDb.withTransactionAsync(async tx => {
        const diary = new DiaryRepo(tx); const original = await diary.getEntry(entry.id);
        if (!original) throw new Error('Diary entry not found');
        if (original.provenance_kind === 'recipe_batch') {
          const resolved = resolveQuantityToBasis(original.food, newQuantity);
          if (resolved.factor > MAX_BATCH_FRACTION + 1e-9) {
            throw new Error('Batch portion cannot exceed the cooked batch');
          }
        }
        // Recalculate from the frozen basis, never today's recipe or catalog record.
        const nutrients = calculateNutrition(original.food, newQuantity);
        const updated = await diary.updateEntry({ ...original, quantity: newQuantity, nutrients,
          unknown_nutrient_counts: original.unknown_nutrient_counts ?? sumNutrients([nutrients]).unknownCount });
        return { original, updated };
      });
      if (!this.isLifecycleCurrent(gen)) return updated;
      this.setUndoAction({ label: 'Portion updated', kind: 'update', run: async () => {
        await this.deps.diary.updateEntry(original);
      }, afterCommit: async () => {
        await this.enqueueEntryHealthSync(original.id, canCommit => this.healthEngine.syncEntryConfirmed(original, canCommit), gen);
      } });
      this.changed('diary');
      await this.enqueueEntryHealthSync(updated.id, canCommit => this.healthEngine.syncEntryConfirmed(updated, canCommit), gen);
      return updated;
    });
  }
  private publishAdd(entries: DiaryEntrySnapshot[], afterAction = false, extra: ResourceScope[] = []) {
    this.latestAdd = entries.length ? { previousRevision: this.getResourceRevision('diary', 'goals'), entries } : null;
    this.publish(['diary', 'library', ...extra], afterAction);
  }
  /** Bridge the single render between a committed insert and the next SQLite read.
   * A missed change, a different day or a changed goal requires a fresh read. */
  additionsSince(date: string, revision: number) {
    const add = this.latestAdd;
    if (!add || add.previousRevision !== revision || add.entries.some(entry => entry.date !== date)) return;
    return add.entries;
  }
  dayAfterAdd(date: string, revision: number, previous: Awaited<ReturnType<AppController['day']>>) {
    const added = this.additionsSince(date, revision);
    if (!added) return;
    const byId = new Map(previous.day?.entries.map(entry => [entry.id, entry]));
    for (const entry of added) byId.set(entry.id, entry);
    const entries = [...byId.values()].sort((a, b) => {
      if (a.occurred_at !== b.occurred_at) return a.occurred_at < b.occurred_at ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return { day: { date, completeness: 'complete' as const, entries }, totals: sumNutrients(entries), goal: previous.goal };
  }
  async day(date: string) {
    const [day, goals] = await Promise.all([this.deps.diary.getDiaryDay(date), this.deps.goals.listGoalPeriods()]);
    return { day, totals: sumNutrients(day?.entries ?? []), goal: getActiveGoalForDate(goals, date) };
  }
  async historyWeek(end: string) {
    isoDateSchema.parse(end);
    const start = shiftDate(end, -6);
    const [days, goals] = await Promise.all([this.deps.diary.listDiaryDays(start, end), this.deps.goals.listGoalPeriods()]);
    return Array.from({ length: 7 }, (_, index) => {
      const date = shiftDate(start, index);
      const day = days.find(item => item.date === date) ?? null;
      return { date, day, totals: sumNutrients(day?.entries ?? []), goal: getActiveGoalForDate(goals, date) };
    });
  }
  private buildDailySeries(start: string, count: number, days: (NutrientAggregate & { date: string })[], goals: GoalPeriod[]) {
    const byDate = new Map(days.map(item => [item.date, item]));
    // GoalsRepo returns validated periods in ascending effective date order.
    let goalIndex = -1;
    return Array.from({ length: count }, (_, index) => {
      const date = shiftDate(start, index);
      const totals = byDate.get(date);
      const entryCount = totals?.entryCount ?? 0;
      while (goalIndex + 1 < goals.length && goals[goalIndex + 1]!.effective_from_date <= date) goalIndex++;
      const goal = goals[goalIndex];
      return {
        date,
        shortLabel: date.slice(8),
        entryCount,
        kcal: totals?.nutrients?.kcal ?? 0,
        targetKcal: goal?.target_kcal ?? null,
        completeness: entryCount > 0 ? ('complete' as const) : ('none' as const),
        proteinG: totals?.nutrients?.protein_g,
        carbsG: totals?.nutrients?.carbs_g,
        fatG: totals?.nutrients?.fat_g,
      };
    });
  }
  async dailyRange(start: string, count: number) {
    const safeCount = Math.max(0, Math.floor(count));
    if (safeCount === 0) return [];
    const end = shiftDate(start, safeCount - 1);
    const [days, goals] = await Promise.all([
      this.deps.diary.listDailyTotals(start, end),
      this.deps.goals.listGoalPeriods(),
    ]);
    return this.buildDailySeries(start, safeCount, days, goals);
  }
  async saveCustomFood(input: unknown, options?: { undoLabel?: string }) {
    const food = foodRecordSchema.parse(input);
    const previous = options?.undoLabel ? await this.deps.library.getCustomFood(food.id) : null;
    await this.deps.library.upsertCustomFood(food);
    if (previous && options?.undoLabel) {
      this.setUndoAction({
        label: options.undoLabel,
        kind: 'update',
        run: async () => {
          await this.deps.library.upsertCustomFood(previous);
        },
      });
    }
    this.changed('library');
    return food;
  }
  async deleteCustomFood(id: string) {
    await this.deps.userDb.withTransactionAsync(async tx => {
      const library = new LibraryRepo(tx);
      const existing = await library.getCustomFood(id);
      await library.deleteCustomFood(id);
      if (!existing) return;
      const key = foodKey(existing);
      const [records, pins] = await Promise.all([
        tx.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryPinnedFoods'),
        tx.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryVisualPins'),
      ]);
      const now = new Date().toISOString();
      if (records) {
        const foods: FoodRecord[] = JSON.parse(records.value_json);
        await tx.runAsync('INSERT INTO preferences(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at', 'libraryPinnedFoods', JSON.stringify(foods.filter(item => foodKey(item) !== key)), now);
      }
      if (pins) {
        const ids: string[] = JSON.parse(pins.value_json);
        await tx.runAsync('INSERT INTO preferences(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at', 'libraryVisualPins', JSON.stringify(ids.filter(item => item !== key)), now);
      }
    });
    this.changed('library');
  }
  resolveBarcode(rawCode: string, symbology?: string): Promise<BarcodeResolution> { return this.barcodeResolver.resolve(rawCode, symbology); }
  async saveCustomFoodWithBarcode(input: unknown, barcode: { rawCode: string; symbology?: string } | null): Promise<FoodRecord> {
    const food = foodRecordSchema.parse(input);
    await this.deps.library.upsertCustomFood(food, barcode); this.changed('library'); return food;
  }
  parseLabelText(text: string) { return parseNutritionLabelText(text); }
  private async readOAuthSession(): Promise<OAuthSession | null> {
    if (this.credentials.getOAuthSession) return this.credentials.getOAuthSession();
    const token = await this.credentials.getOAuthToken();
    return token ? { accessToken: token } : null;
  }
  private async saveOAuthSession(session: OAuthSession): Promise<void> {
    if (this.credentials.setOAuthSession) await this.credentials.setOAuthSession(session);
    else await this.credentials.setOAuthToken(session.accessToken);
  }
  private async resolveValidOAuthAccessToken(
    forceRefresh = false,
    expectedGen = this.credentialGeneration,
    callerSignal?: AbortSignal,
    expectedConsentGen = this.aiConsentGeneration,
    expectedResetGen = this.dataResetGeneration,
  ): Promise<string | null> {
    const isRefreshCurrent = () =>
      !this.closed
      && this.resetDepth === 0
      && this.credentialGeneration === expectedGen
      && this.aiConsentGeneration === expectedConsentGen
      && this.dataResetGeneration === expectedResetGen;
    if (callerSignal?.aborted) throw new AIError('timeout');
    if (!isRefreshCurrent()) return null;
    const session = await this.readOAuthSession();
    if (!session || !isRefreshCurrent()) return null;
    const expiringSoon = session.expiresAtMs !== undefined && Date.now() >= session.expiresAtMs - 60_000;
    if (!forceRefresh && !expiringSoon) return session.accessToken;
    const clientId = session.clientId ?? process.env.EXPO_PUBLIC_OPENAI_OAUTH_CLIENT_ID?.trim();
    if (!session.refreshToken || !clientId) {
      if (forceRefresh) {
        await this.withCredentialLock(async () => {
          if (!isRefreshCurrent()) return;
          this.invalidateCredentials();
          await this.credentials.clearOAuthToken();
          this.changed('ai');
        });
        return null;
      }
      return session.accessToken;
    }
    if (
      !this.refreshingOAuth
      || this.refreshingOAuth.gen !== expectedGen
      || this.refreshingOAuth.consentGen !== expectedConsentGen
      || this.refreshingOAuth.resetGen !== expectedResetGen
    ) {
      const refreshGen = expectedGen;
      const refreshConsentGen = expectedConsentGen;
      const refreshResetGen = expectedResetGen;
      const attemptedRefreshToken = session.refreshToken!;
      const refreshAbort = new AbortController();
      const abortRefresh = () => refreshAbort.abort();
      const credSignal = this.credentialAbortController.signal;
      const requestSignal = this.aiRequestAbortController.signal;
      credSignal.addEventListener('abort', abortRefresh, { once: true });
      requestSignal.addEventListener('abort', abortRefresh, { once: true });
      if (credSignal.aborted || requestSignal.aborted || !isRefreshCurrent()) abortRefresh();
      const refreshTimer = setTimeout(abortRefresh, 15_000);
      let promise: Promise<string | null> | undefined;
      promise = (async () => {
        try {
          // Re-check latest stored session before hitting the token endpoint in case a peer just rotated the refresh token.
          const latest = await this.readOAuthSession();
          if (!isRefreshCurrent() || !latest) return null;
          if (latest.refreshToken && latest.refreshToken !== attemptedRefreshToken) {
            const stillFresh = latest.expiresAtMs === undefined || Date.now() < latest.expiresAtMs - 60_000;
            if (!forceRefresh && stillFresh) return latest.accessToken;
          }
          const activeRefreshToken = latest.refreshToken ?? attemptedRefreshToken;
          const tokens = await refreshAccessToken({
            clientId,
            refreshToken: activeRefreshToken,
            fetch: this.deps.aiFetch,
            signal: refreshAbort.signal,
          });
          if (!isRefreshCurrent()) return null;
          if (tokens.scope !== undefined && !hasRequiredOAuthScope(tokens.scope)) {
            throw new AIError('auth_expired');
          }
          const next: OAuthSession = {
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token ?? activeRefreshToken,
            expiresAtMs: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
            clientId,
            ...(latest.accountSubject ?? session.accountSubject ? { accountSubject: latest.accountSubject ?? session.accountSubject } : {}),
          };
          let saved = false;
          await this.withCredentialLock(async () => {
            if (!isRefreshCurrent()) return;
            await this.saveOAuthSession(next);
            saved = true;
          });
          return saved ? next.accessToken : null;
        } catch (error) {
          if (error instanceof AIError && error.code === 'auth_expired') {
            await this.withCredentialLock(async () => {
              if (!isRefreshCurrent()) return;
              const current = await this.readOAuthSession();
              if (!isRefreshCurrent()) return;
              if (current?.refreshToken && current.refreshToken !== attemptedRefreshToken) return;
              this.invalidateCredentials({ userInitiated: false });
              await this.credentials.clearOAuthToken();
              this.changed('ai');
            });
          }
          throw error;
        } finally {
          clearTimeout(refreshTimer);
          credSignal.removeEventListener('abort', abortRefresh);
          requestSignal.removeEventListener('abort', abortRefresh);
          if (this.refreshingOAuth?.promise === promise) {
            this.refreshingOAuth = null;
          }
        }
      })();
      this.refreshingOAuth = { gen: refreshGen, consentGen: refreshConsentGen, resetGen: refreshResetGen, promise };
    }
    const inflight = this.refreshingOAuth.promise;
    const waitResult = callerSignal
      ? new Promise<string | null>((resolve, reject) => {
          if (callerSignal.aborted) {
            reject(new AIError('timeout'));
            return;
          }
          const onAbort = () => reject(new AIError('timeout'));
          callerSignal.addEventListener('abort', onAbort, { once: true });
          inflight.then(
            value => { callerSignal.removeEventListener('abort', onAbort); resolve(value); },
            error => { callerSignal.removeEventListener('abort', onAbort); reject(error); },
          );
        })
      : inflight;
    try {
      return await waitResult;
    } catch (error) {
      if (
        !forceRefresh &&
        !(error instanceof AIError && error.code === 'auth_expired') &&
        !callerSignal?.aborted &&
        this.credentialGeneration === expectedGen
      ) {
        return session.accessToken;
      }
      throw error;
    }
  }
  private async aiConnection() {
    const oauth = await this.readOAuthSession();
    if (oauth?.accessToken) return { mode: 'chatgpt_oauth' as const, token: oauth.accessToken };
    const key = await this.credentials.getApiKey();
    return key ? { mode: 'api_key' as const, token: key } : null;
  }
  private getCachedAIModels(): AIModelOption[] {
    return this.availableModelsCache?.gen === this.credentialGeneration
      ? [...this.availableModelsCache.models]
      : [...AI_MODEL_OPTIONS];
  }
  private getAIModelsState(connected: boolean): { status: AIModelsCatalogState; error: string | null } {
    if (!connected) return { status: 'idle', error: null };
    if (this.fetchingModels?.gen === this.credentialGeneration) return { status: 'loading', error: null };
    if (this.modelsCatalogState?.gen === this.credentialGeneration) {
      return { status: this.modelsCatalogState.status, error: this.modelsCatalogState.error };
    }
    return { status: 'idle', error: null };
  }
  private getFreshModelsCache(expectedGen: number, options?: { allowManifestRetry?: boolean }) {
    const cache = this.availableModelsCache;
    if (!cache || cache.gen !== expectedGen) return null;
    if (Date.now() >= cache.expiresAtMs) return null;
    if (!options?.allowManifestRetry && cache.manifestNeedsRefresh) return null;
    return cache;
  }
  private isDiscoveryCurrent(ctx: {
    gen: number;
    consentGen: number;
    resetGen: number;
    requestId?: number | undefined;
  }): boolean {
    return (
      !this.closed
      && this.resetDepth === 0
      && this.pendingCredentialMutations === 0
      && this.credentialGeneration === ctx.gen
      && this.aiConsentGeneration === ctx.consentGen
      && this.dataResetGeneration === ctx.resetGen
      && (ctx.requestId === undefined || this.modelFetchAttempt === ctx.requestId)
    );
  }
  private resolveEffectiveModel(
    preferences: AppPreferences,
    models: readonly AIModelOption[],
    manifest: AIModelManifest,
  ): string {
    if (
      preferences.aiModelPinnedByUser
      && !LEGACY_RETIRED_AI_MODELS.has(preferences.aiModel)
      && models.some(option => option.id === preferences.aiModel)
    ) {
      return preferences.aiModel;
    }
    return pickPreferredAIModel(models, undefined, manifest);
  }
  private getActiveAIModelManifest(): AIModelManifest {
    return this.aiModelManifestCache?.manifest ?? BUNDLED_AI_MODEL_MANIFEST;
  }
  private async resolveAIModelManifest(context: {
    requestId: number;
    gen: number;
    consentGen: number;
    resetGen: number;
    force?: boolean | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<{ manifest: AIModelManifest; expiresAtMs: number; needsRefresh: boolean }> {
    const now = Date.now();
    if (!this.deps.aiModelManifestFetch) {
      return {
        manifest: this.getActiveAIModelManifest(),
        expiresAtMs: now + AppController.AI_MODEL_MANIFEST_TTL_MS,
        needsRefresh: false,
      };
    }
    if (
      !context.force
      && !this.aiModelManifestDirty
      && this.aiModelManifestCache
      && now < this.aiModelManifestCache.expiresAtMs
    ) {
      return {
        manifest: this.aiModelManifestCache.manifest,
        expiresAtMs: this.aiModelManifestCache.expiresAtMs,
        needsRefresh: false,
      };
    }
    const fetched = await fetchAIModelManifest(
      this.deps.aiModelManifestUrl ?? DEFAULT_AI_MODEL_MANIFEST_URL,
      { fetch: this.deps.aiModelManifestFetch, signal: context.signal },
    );
    if (fetched && this.isDiscoveryCurrent(context)) {
      const fetchedAtMs = Date.now();
      const expiresAtMs = fetchedAtMs + AppController.AI_MODEL_MANIFEST_TTL_MS;
      this.aiModelManifestCache = { manifest: fetched, fetchedAtMs, expiresAtMs };
      this.aiModelManifestDirty = false;
      return { manifest: fetched, expiresAtMs, needsRefresh: false };
    }
    // Manifest refresh failed: mark dirty so the next ordinary refresh retries fetching it
    // instead of silently keeping stale policy until the 6-hour TTL expires.
    if (this.isDiscoveryCurrent(context)) {
      this.aiModelManifestDirty = true;
    }
    if (this.aiModelManifestCache && Date.now() < this.aiModelManifestCache.expiresAtMs) {
      return {
        manifest: this.aiModelManifestCache.manifest,
        expiresAtMs: this.aiModelManifestCache.expiresAtMs,
        needsRefresh: true,
      };
    }
    return {
      manifest: this.getActiveAIModelManifest(),
      expiresAtMs: Date.now() + AppController.AI_MODEL_MANIFEST_TTL_MS,
      needsRefresh: true,
    };
  }
  private async reconcileAIModel(
    models: readonly AIModelOption[],
    expectedGen: number,
    expectedConsentGen: number,
    expectedResetGen: number,
    expectedRequestId?: number,
    manifest?: AIModelManifest,
  ): Promise<string | null> {
    if (!models.length) return null;
    const ctx = {
      gen: expectedGen,
      consentGen: expectedConsentGen,
      resetGen: expectedResetGen,
      requestId: expectedRequestId,
    };
    if (!this.isDiscoveryCurrent(ctx)) return null;
    const activeManifest = manifest ?? this.getActiveAIModelManifest();
    let updated = false;
    const resolved = await this.deps.userDb.withTransactionAsync(async tx => {
      if (!this.isDiscoveryCurrent(ctx)) return null;
      const current = await readPreferences(tx);
      if (!current.aiConsentAccepted) return null;
      const effective = this.resolveEffectiveModel(current, models, activeManifest);
      // Preserve explicit user pins even when the pinned model is temporarily absent on this account;
      // the effective model is returned in-memory without erasing the user's saved pin.
      if (current.aiModelPinnedByUser) {
        return effective;
      }
      if (effective === current.aiModel) {
        return current.aiModel;
      }
      if (!this.isDiscoveryCurrent(ctx)) return null;
      const now = new Date().toISOString();
      await tx.runAsync(
        'INSERT INTO preferences(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',
        'aiModel',
        JSON.stringify(effective),
        now,
      );
      updated = true;
      return effective;
    });
    if (updated) this.changed('preferences', 'ai');
    return resolved;
  }
  async getAIStatus(): Promise<{
    mode: AIAuthMode;
    model: string;
    modelPinnedByUser: boolean;
    consentAccepted: boolean;
    maskedKey: string | null;
    statusLabel: string;
    models: AIModelOption[];
    modelsLoading: boolean;
    modelsState: AIModelsCatalogState;
    modelsError: string | null;
    credentialGeneration: number;
    oauthPending: boolean;
    oauthAttemptId: number | null;
  }> {
    const [oauth, preferences, key] = await Promise.all([this.readOAuthSession(), this.getPreferences(), this.credentials.getApiKey()]);
    const mode = oauth?.accessToken ? 'chatgpt_oauth' : key ? 'api_key' : 'disconnected';
    const connected = mode !== 'disconnected';
    const catalogState = this.getAIModelsState(connected);
    const loadedCache = connected && catalogState.status === 'loaded'
      ? this.getFreshModelsCache(this.credentialGeneration, { allowManifestRetry: true })
      : null;
    const effectiveCatalogState = connected && catalogState.status === 'loaded' && !loadedCache
      ? { status: 'idle' as const, error: null }
      : catalogState;
    const models = connected
      ? (loadedCache ? [...loadedCache.models] : [])
      : [...AI_MODEL_OPTIONS];
    const effectiveModel = loadedCache
      ? this.resolveEffectiveModel(preferences, loadedCache.models, loadedCache.manifest)
      : preferences.aiModel;
    return {
      mode,
      model: effectiveModel,
      modelPinnedByUser: preferences.aiModelPinnedByUser,
      consentAccepted: preferences.aiConsentAccepted,
      maskedKey: key ? maskSecretKey(key) : null,
      statusLabel: mode === 'chatgpt_oauth' ? 'Connected with ChatGPT' : connected ? 'Connected with OpenAI API key' : 'AI disconnected',
      models,
      modelsLoading: effectiveCatalogState.status === 'loading',
      modelsState: effectiveCatalogState.status,
      modelsError: effectiveCatalogState.error,
      credentialGeneration: this.credentialGeneration,
      oauthPending: Boolean(this.activeOAuthCancel),
      oauthAttemptId: this.activeOAuthCancel ? this.oauthConnectAttempt : null,
    };
  }
  async refreshAvailableAIModels(options?: { force?: boolean; signal?: AbortSignal; connection?: { mode: 'chatgpt_oauth' | 'api_key'; token: string } }): Promise<AIModelOption[]> {
    const waitForShared = (shared: Promise<AIModelOption[]>, callerSignal?: AbortSignal): Promise<AIModelOption[]> => {
      if (!callerSignal) return shared;
      if (callerSignal.aborted) return Promise.resolve(this.getCachedAIModels());
      return new Promise<AIModelOption[]>(resolve => {
        const onAbort = () => resolve(this.getCachedAIModels());
        callerSignal.addEventListener('abort', onAbort, { once: true });
        shared.then(
          value => { callerSignal.removeEventListener('abort', onAbort); resolve(value); },
          () => { callerSignal.removeEventListener('abort', onAbort); resolve(this.getCachedAIModels()); },
        );
      });
    };
    try {
      if (options?.signal?.aborted || this.closed || this.resetDepth > 0 || this.pendingCredentialMutations > 0) {
        return this.getCachedAIModels();
      }
      const capturedGen = this.credentialGeneration;
      const capturedConsentGen = this.aiConsentGeneration;
      const capturedResetGen = this.dataResetGeneration;
      const discoverySignal = this.modelDiscoveryAbortController.signal;
      const preferences = await this.getPreferences();
      if (
        !preferences.aiConsentAccepted
        || !this.isDiscoveryCurrent({ gen: capturedGen, consentGen: capturedConsentGen, resetGen: capturedResetGen })
      ) {
        return this.getCachedAIModels();
      }
      const freshCache = !options?.force ? this.getFreshModelsCache(capturedGen) : null;
      if (freshCache) {
        if (this.modelsCatalogState?.gen !== capturedGen || this.modelsCatalogState.status !== 'loaded') {
          this.modelsCatalogState = { gen: capturedGen, status: 'loaded', error: null };
          this.changed('ai');
        }
        const cached = [...freshCache.models];
        await this.reconcileAIModel(cached, capturedGen, capturedConsentGen, capturedResetGen, undefined, freshCache.manifest);
        return cached;
      }
      if (!options?.force && this.fetchingModels?.gen === capturedGen) {
        return waitForShared(this.fetchingModels.promise, options?.signal);
      }
      const connection = options?.connection ?? await this.aiConnection();
      if (
        !connection
        || options?.signal?.aborted
        || !this.isDiscoveryCurrent({ gen: capturedGen, consentGen: capturedConsentGen, resetGen: capturedResetGen })
      ) {
        return [...AI_MODEL_OPTIONS];
      }
      if (!options?.force && this.fetchingModels?.gen === capturedGen) {
        return waitForShared(this.fetchingModels.promise, options?.signal);
      }
      const requestId = ++this.modelFetchAttempt;
      const discoveryCtx = {
        gen: capturedGen,
        consentGen: capturedConsentGen,
        resetGen: capturedResetGen,
        requestId,
      };
      let promise: Promise<AIModelOption[]> | undefined;
      promise = (async () => {
        try {
          const manifestResolutionPromise = this.resolveAIModelManifest({
            ...discoveryCtx,
            force: options?.force,
            signal: discoverySignal,
          });
          const manifestPromise = manifestResolutionPromise.then(result => result.manifest);
          const models = await fetchOpenAIModelCatalog({
            getAccessToken: async signal => {
              if (!this.isDiscoveryCurrent(discoveryCtx)) return null;
              if (!(await this.getPreferences()).aiConsentAccepted) return null;
              if (!this.isDiscoveryCurrent(discoveryCtx)) return null;
              if (connection.mode === 'api_key') {
                const key = await this.credentials.getApiKey();
                return this.isDiscoveryCurrent(discoveryCtx) ? key : null;
              }
              return this.resolveValidOAuthAccessToken(false, capturedGen, signal, capturedConsentGen, capturedResetGen);
            },
            onAuthExpiredRetry:
              connection.mode === 'chatgpt_oauth'
                ? async signal => {
                    if (!this.isDiscoveryCurrent(discoveryCtx)) return null;
                    if (!(await this.getPreferences()).aiConsentAccepted) return null;
                    if (!this.isDiscoveryCurrent(discoveryCtx)) return null;
                    return this.resolveValidOAuthAccessToken(true, capturedGen, signal, capturedConsentGen, capturedResetGen);
                  }
                : undefined,
            canSendRequest: () => this.isDiscoveryCurrent(discoveryCtx),
            authAbortSignal: discoverySignal,
            fetch: this.deps.aiFetch,
            manifest: manifestPromise,
          });
          const resolvedManifestInfo = await manifestResolutionPromise;
          if (this.isDiscoveryCurrent(discoveryCtx)) {
            if (models.length > 0) {
              this.confirmedEmptyCatalogGen = null;
              this.availableModelsCache = {
                gen: capturedGen,
                models,
                manifest: resolvedManifestInfo.manifest,
                expiresAtMs: Math.min(
                  Date.now() + AppController.AI_MODEL_MANIFEST_TTL_MS,
                  resolvedManifestInfo.expiresAtMs,
                ),
                manifestNeedsRefresh: resolvedManifestInfo.needsRefresh,
              };
              this.modelsCatalogState = { gen: capturedGen, status: 'loaded', error: null };
              await this.reconcileAIModel(
                models,
                capturedGen,
                capturedConsentGen,
                capturedResetGen,
                requestId,
                resolvedManifestInfo.manifest,
              );
              this.changed('ai');
              return [...models];
            }
            this.availableModelsCache = null;
            this.confirmedEmptyCatalogGen = capturedGen;
            this.modelsCatalogState = { gen: capturedGen, status: 'empty', error: 'No compatible models were returned for this account.' };
            this.changed('ai');
            return [];
          }
          return this.getCachedAIModels();
        } catch (error) {
          if (this.isDiscoveryCurrent(discoveryCtx)) {
            // If a fresh manifest was already loaded during this failed catalog refresh,
            // apply its hidden_models / non_vision_models to any prior cache so inference cannot use newly hidden models.
            if (this.availableModelsCache?.gen === capturedGen) {
              const latestManifest = this.getActiveAIModelManifest();
              const hidden = new Set(latestManifest.hidden_models.map(id => id.toLowerCase()));
              const nonVision = new Set(latestManifest.non_vision_models.map(id => id.toLowerCase()));
              const filtered = this.availableModelsCache.models.filter(
                model => !hidden.has(model.id.toLowerCase()) && !nonVision.has(model.id.toLowerCase()),
              );
              if (filtered.length > 0) {
                this.availableModelsCache = {
                  ...this.availableModelsCache,
                  models: filtered,
                  manifest: latestManifest,
                };
              } else {
                this.availableModelsCache = null;
              }
            }
            const message = error instanceof AIError
              ? error.code === 'auth_expired'
                ? 'Sign-in expired. Reconnect to load models.'
                : error.code === 'plan_ineligible'
                  ? error.message
                  : 'Could not load models from OpenAI.'
              : 'Could not load models from OpenAI.';
            this.modelsCatalogState = { gen: capturedGen, status: 'error', error: message };
            this.changed('ai');
          }
          return this.getCachedAIModels();
        } finally {
          if (this.fetchingModels?.promise === promise) {
            this.fetchingModels = null;
            this.changed('ai');
          }
        }
      })();
      this.fetchingModels = { gen: capturedGen, requestId, promise };
      this.modelsCatalogState = { gen: capturedGen, status: 'loading', error: null };
      this.changed('ai');
      return waitForShared(promise, options?.signal);
    } catch {
      return this.getCachedAIModels();
    }
  }
  async setAIConsent(accepted: boolean): Promise<void> { await this.updatePreferences({ aiConsentAccepted: accepted }); }
  async setAIModel(model: string): Promise<void> {
    const trimmed = model.trim();
    if (!trimmed) throw new Error('Choose a valid model.');
    if (LEGACY_RETIRED_AI_MODELS.has(trimmed)) throw new Error('This model has been retired. Choose a current model.');
    await this.updatePreferences({ aiModel: trimmed, aiModelPinnedByUser: true });
  }
  async resetAIModelToAuto(): Promise<void> {
    const cached = this.getFreshModelsCache(this.credentialGeneration);
    const activeManifest = cached?.manifest ?? this.getActiveAIModelManifest();
    const fallbackAuto = pickPreferredAIModel(cached?.models ?? AI_MODEL_OPTIONS, undefined, activeManifest);
    await this.updatePreferences({ aiModel: fallbackAuto, aiModelPinnedByUser: false });
    this.changed('ai');
  }
  async saveApiKey(apiKey: string): Promise<void> {
    const key = apiKey.trim(); if (!key) throw new Error('Enter an OpenAI API key');
    this.pendingCredentialMutations++;
    this.invalidateCredentials();
    try {
      await this.withCredentialLock(async () => {
        this.invalidateCredentials();
        await this.credentials.setApiKey(key);
        await this.credentials.clearOAuthToken();
        this.draftGeneration++;
        this.changed('ai');
      });
    } finally {
      this.pendingCredentialMutations--;
    }
  }
  cancelChatGPTOAuth(): void {
    this.activeOAuthCancel?.();
  }
  cancelPendingOAuthCallback(attemptId?: number): void {
    if (attemptId !== undefined && this.oauthConnectAttempt !== attemptId) return;
    this.activeOAuthCallbackCancel?.();
  }
  private oauthHostId: string | null = null;
  private async getOrCreateOAuthHostId(): Promise<string> {
    const stored = (await this.credentials.getOAuthHostId?.())?.trim();
    if (stored) {
      this.oauthHostId = stored;
      return stored;
    }
    if (this.oauthHostId) return this.oauthHostId;
    const hostId = `urn:uuid:${generateId()}`;
    this.oauthHostId = hostId;
    await this.credentials.setOAuthHostId?.(hostId);
    return hostId;
  }
  async connectChatGPTOAuth(): Promise<{ ok: boolean; message: string }> {
    if (!this.deps.loopbackAuth) return { ok: false, message: 'Sign in with ChatGPT requires a native mobile dev build with the 127.0.0.1 loopback listener. You can connect an OpenAI API key right now, or keep tracking manually.' };
    // Cancel any prior in-flight loopback attempt so its listener socket closes immediately.
    this.activeOAuthCancel?.();
    const attemptId = ++this.oauthConnectAttempt;
    const startManualGen = this.manualCredentialGeneration;
    let session: Awaited<ReturnType<LoopbackAuthPort['listen']>> | undefined;
    let cancelledByUser = false;
    let callbackReceived = false;
    let failureMessage = 'Could not start ChatGPT sign-in.';
    const timeout = new AbortController();
    let timer = setTimeout(() => timeout.abort(), OAUTH_CALLBACK_TIMEOUT_MS);
    const cancelAttempt = () => {
      cancelledByUser = true;
      timeout.abort();
    };
    const cancelIfAwaitingCallback = () => {
      if (!callbackReceived) cancelAttempt();
    };
    this.activeOAuthCancel = cancelAttempt;
    this.activeOAuthCallbackCancel = cancelIfAwaitingCallback;
    this.changed('ai');
    try {
      const envClientId = process.env.EXPO_PUBLIC_OPENAI_OAUTH_CLIENT_ID?.trim();
      const [existingSession, storedRegistration] = await Promise.all([
        this.readOAuthSession(),
        this.credentials.getOAuthRegistration?.() ?? Promise.resolve(null),
      ]);
      if (cancelledByUser || timeout.signal.aborted) {
        throw new AIError('timeout');
      }
      const requestedClientId = envClientId || existingSession?.clientId?.trim() || storedRegistration?.clientId?.trim() || OPENAI_DYNAMIC_CLIENT_ID;
      const extAgentHostId = envClientId ? undefined : await this.getOrCreateOAuthHostId();
      if (cancelledByUser || timeout.signal.aborted) {
        throw new AIError('timeout');
      }
      const pkce = await generatePkcePair(this.deps.pkceCrypto ?? undefined);
      if (cancelledByUser || timeout.signal.aborted) {
        throw new AIError('timeout');
      }
      session = await this.deps.loopbackAuth.listen({ host: '127.0.0.1', path: '/callback', expectedState: pkce.state, signal: timeout.signal });
      const callback = session.callback;
      // Attach a handler before opening the browser so cancellation cannot reject unobserved.
      void callback.catch(() => undefined);
      const authUrl = buildAuthorizationUrl({
        clientId: requestedClientId,
        port: session.port,
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
        nonce: pkce.nonce,
        extAgentHostId,
        agentNameHint: requestedClientId === OPENAI_DYNAMIC_CLIENT_ID ? DEFAULT_AGENT_NAME_HINT : undefined,
      });
      failureMessage = 'Could not receive the ChatGPT sign-in response from the browser.';
      let dismissBrowser: (() => void) | undefined;
      let browserOutcome: Promise<never> | null = null;
      let callbackAccepted = false;
      try {
        const webBrowser = await import('expo-web-browser');
        // Launch in-app Custom Tabs / Safari without awaiting Android's immediate 'opened' result;
        // Fail fast on iOS user cancellation while ignoring programmatic dismissal after callback receipt.
        browserOutcome = webBrowser.openBrowserAsync(authUrl).then(
          result => {
            if (callbackAccepted) return new Promise<never>(() => {});
            if (result?.type === 'cancel' || result?.type === 'dismiss') {
              cancelledByUser = true;
              throw new Error('ChatGPT sign-in was cancelled.');
            }
            return new Promise<never>(() => {});
          },
          async () => {
            const { openURL } = await import('expo-linking');
            await openURL(authUrl);
            return new Promise<never>(() => {});
          },
        );
        void browserOutcome.catch(() => undefined);
        dismissBrowser = () => {
          void Promise.resolve().then(() => webBrowser.dismissBrowser?.()).catch(() => undefined);
        };
      } catch {
        const { openURL } = await import('expo-linking');
        await openURL(authUrl);
      }
      const timeoutPromise = new Promise<never>((_, reject) => {
        const abort = () => reject(new AIError('timeout'));
        if (timeout.signal.aborted) abort(); else timeout.signal.addEventListener('abort', abort, { once: true });
      });
      const acceptedCallback = callback.then(res => {
        callbackAccepted = true;
        callbackReceived = true;
        return res;
      });
      const response = await Promise.race([
        acceptedCallback,
        timeoutPromise,
        ...(browserOutcome ? [browserOutcome] : []),
      ]).finally(() => { dismissBrowser?.(); });
      callbackReceived = true;
      if (timeout.signal.aborted) throw new AIError('timeout');
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(), OAUTH_TOKEN_TIMEOUT_MS);
      failureMessage = 'The browser returned to the app, but the ChatGPT sign-in code could not be exchanged.';
      const issuedClientId = response.clientId?.trim();
      if (requestedClientId !== OPENAI_DYNAMIC_CLIENT_ID && issuedClientId && issuedClientId !== requestedClientId) {
        return { ok: false, message: 'OpenAI returned a different client ID than the one used to start sign-in.' };
      }
      const effectiveClientId = issuedClientId || requestedClientId;
      if (effectiveClientId === OPENAI_DYNAMIC_CLIENT_ID) {
        return { ok: false, message: 'OpenAI returned from sign-in without issuing a client ID. Registration is incomplete.' };
      }
      if (requestedClientId === OPENAI_DYNAMIC_CLIENT_ID) {
        const retained = await this.withCredentialLock(async () => {
          if (timeout.signal.aborted || this.oauthConnectAttempt !== attemptId || this.manualCredentialGeneration !== startManualGen) return false;
          // The issued client ID can be reused even if the one-time code exchange fails.
          await this.credentials.setOAuthRegistration?.({ clientId: effectiveClientId });
          return true;
        });
        if (!retained) {
          if (cancelledByUser || timeout.signal.aborted) throw new AIError('timeout');
          return { ok: false, message: 'AI settings changed during sign-in. Try connecting again if needed.' };
        }
      }
      // The native listener can receive the callback before Chrome has handed the foreground back.
      await this.deps.waitForOAuthForeground?.(timeout.signal);
      if (timeout.signal.aborted) throw new AIError('timeout');
      const tokens = await exchangeAuthorizationCode({
        clientId: effectiveClientId,
        port: session.port,
        code: response.code,
        state: response.state,
        codeVerifier: pkce.codeVerifier,
        expectedState: pkce.state,
        fetch: this.deps.aiFetch,
        signal: timeout.signal,
      });
      if (!hasRequiredOAuthScope(tokens.scope)) {
        return {
          ok: false,
          message: 'Your ChatGPT plan did not grant direct token access for this app. Check your ChatGPT plan settings or connect an OpenAI API key.',
        };
      }
      failureMessage = 'OpenAI returned a sign-in token, but the app could not verify it.';
      if (!tokens.id_token) {
        throw new AIError('auth_expired');
      }
      const verifiedIdentity = await verifyOAuthIdToken({
        idToken: tokens.id_token,
        expectedNonce: pkce.nonce,
        expectedAudience: effectiveClientId,
        fetch: this.deps.aiFetch,
        pkceCrypto: this.deps.pkceCrypto ?? undefined,
        signal: timeout.signal,
      });
      if (
        existingSession?.accountSubject &&
        existingSession.clientId === effectiveClientId &&
        verifiedIdentity.sub !== existingSession.accountSubject
      ) {
        return {
          ok: false,
          message: 'Signed in to a different ChatGPT account than the active session. Disconnect first to switch accounts.',
        };
      }
      failureMessage = 'The device could not save the ChatGPT sign-in session.';
      const committed = await this.withCredentialLock(async () => {
        if (cancelledByUser || timeout.signal.aborted || this.oauthConnectAttempt !== attemptId || this.manualCredentialGeneration !== startManualGen) {
          return false;
        }
        this.pendingCredentialMutations++;
        this.invalidateCredentials();
        try {
          await this.saveOAuthSession({
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token,
            expiresAtMs: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
            clientId: effectiveClientId,
            accountSubject: verifiedIdentity.sub,
          });
          await this.credentials.setOAuthRegistration?.({
            clientId: effectiveClientId,
            accountSubject: verifiedIdentity.sub,
          });
          await this.credentials.clearApiKey();
          this.draftGeneration++;
          this.changed('ai');
          return true;
        } finally {
          this.pendingCredentialMutations--;
        }
      });
      if (!committed) {
        if (cancelledByUser) return { ok: false, message: 'ChatGPT sign-in was cancelled.' };
        return { ok: false, message: 'AI settings changed during sign-in. Try connecting again if needed.' };
      }
      return { ok: true, message: 'Connected with ChatGPT.' };
    } catch (error) {
      if (cancelledByUser) return { ok: false, message: 'ChatGPT sign-in was cancelled.' };
      if (timeout.signal.aborted || (error instanceof AIError && error.code === 'timeout')) {
        return { ok: false, message: callbackReceived
          ? 'ChatGPT sign-in returned to the app, but completing the connection timed out.'
          : 'ChatGPT sign-in timed out while waiting for the browser.' };
      }
      if (error instanceof AIError && error.code === 'quota_exhausted') {
        return { ok: false, message: 'OpenAI is limiting sign-in requests. Try again later.' };
      }
      if (error instanceof OAuthTokenError) {
        if (error.transport) {
          const messages = {
            dns: 'The device could not resolve OpenAI’s token server address.',
            tls: 'The device could not establish a secure connection to OpenAI’s token server.',
            timeout: 'The request to OpenAI’s token server timed out.',
            connection: 'The connection to OpenAI’s token server closed before it returned a response.',
            request: 'The app could not complete the token request. No HTTP response was received.',
          };
          return { ok: false, message: messages[error.transport] };
        }
        const detail = error.rejection
          ? `OpenAI rejected the token request (${error.rejection}).`
          : error.code === 'malformed_output'
            ? 'OpenAI returned an unreadable or incomplete token response.'
            : error.status === undefined
              ? 'The app could not reach the OpenAI token endpoint.'
              : `OpenAI rejected the token request (HTTP ${error.status}).`;
        return { ok: false, message: detail };
      }
      return { ok: false, message: failureMessage };
    }
    finally {
      clearTimeout(timer);
      let cleared = false;
      if (this.activeOAuthCancel === cancelAttempt) {
        this.activeOAuthCancel = null;
        cleared = true;
      }
      if (this.activeOAuthCallbackCancel === cancelIfAwaitingCallback) this.activeOAuthCallbackCancel = null;
      if (cleared) this.changed('ai');
      await session?.close().catch(() => {});
    }
  }
  async disconnectAI(): Promise<{ revokedRemote: boolean }> {
    this.pendingCredentialMutations++;
    this.invalidateCredentials();
    let revokedContext: { clientId: string | undefined; tokenToRevoke: string | undefined };
    try {
      revokedContext = await this.withCredentialLock(async () => {
        this.invalidateCredentials();
        this.draftGeneration++;
        const session = await this.readOAuthSession();
        const clientId = session?.clientId ?? process.env.EXPO_PUBLIC_OPENAI_OAUTH_CLIENT_ID?.trim();
        const tokenToRevoke = session?.refreshToken ?? session?.accessToken;
        const results = await Promise.allSettled([
          this.credentials.clearOAuthToken(),
          this.credentials.clearApiKey(),
        ]);
        this.changed('ai');
        const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failed) throw failed.reason;
        return { clientId, tokenToRevoke };
      });
    } finally {
      this.pendingCredentialMutations--;
    }
    if (!revokedContext.clientId || !revokedContext.tokenToRevoke) {
      return { revokedRemote: true };
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 5_000);
    try {
      const revokedRemote = await revokeOAuthToken({
        clientId: revokedContext.clientId,
        token: revokedContext.tokenToRevoke,
        fetch: this.deps.aiFetch,
        signal: abort.signal,
      });
      return { revokedRemote };
    } finally {
      clearTimeout(timer);
    }
  }
  private async connectedProvider(signal?: AbortSignal) {
    if (this.closed || this.resetDepth > 0) throw new AIError('refusal');
    if (this.pendingCredentialMutations > 0) throw new AIError('not_connected');
    if (signal?.aborted) throw new AIError('timeout');
    const capturedGen = this.credentialGeneration;
    const capturedConsentGen = this.aiConsentGeneration;
    const capturedResetGen = this.dataResetGeneration;
    const authAbortSignal = this.aiRequestAbortController.signal;
    const productSearchSignal = this.productSearchAbortController.signal;
    const assertInferenceAllowed = () => {
      if (this.pendingCredentialMutations > 0 || this.credentialGeneration !== capturedGen) throw new AIError('not_connected');
      if (this.closed || this.resetDepth > 0 || this.dataResetGeneration !== capturedResetGen || this.aiConsentGeneration !== capturedConsentGen) {
        throw new AIError('refusal');
      }
    };
    const connection = await this.aiConnection();
    assertInferenceAllowed();
    if (!connection) throw new AIError('not_connected');
    let preferences = await this.getPreferences();
    assertInferenceAllowed();
    if (!preferences.aiConsentAccepted) throw new AIError('refusal');
    let effectiveModel = preferences.aiModel;
    if (!this.deps.aiProviderFactory && !this.getFreshModelsCache(capturedGen)) {
      await this.refreshAvailableAIModels({ connection, ...(signal ? { signal } : {}) });
      if (signal?.aborted) throw new AIError('timeout');
      assertInferenceAllowed();
      preferences = await this.getPreferences();
      assertInferenceAllowed();
      if (!preferences.aiConsentAccepted) throw new AIError('refusal');
    }
    if (
      !this.deps.aiProviderFactory
      && (
        this.confirmedEmptyCatalogGen === capturedGen
        || (this.modelsCatalogState?.gen === capturedGen && this.modelsCatalogState.status === 'empty')
      )
    ) {
      throw new AIError(connection.mode === 'chatgpt_oauth' ? 'plan_ineligible' : 'refusal');
    }
    const latestManifest = this.getActiveAIModelManifest();
    const hidden = new Set(latestManifest.hidden_models.map(id => id.toLowerCase()));
    const nonVision = new Set(latestManifest.non_vision_models.map(id => id.toLowerCase()));
    const loadedCache = this.availableModelsCache?.gen === capturedGen ? this.availableModelsCache : null;
    if (loadedCache) {
      const eligibleModels = loadedCache.models.filter(
        model => !hidden.has(model.id.toLowerCase()) && !nonVision.has(model.id.toLowerCase()),
      );
      if (eligibleModels.length === 0) {
        throw new AIError(connection.mode === 'chatgpt_oauth' ? 'plan_ineligible' : 'refusal');
      }
      const reconciled = await this.reconcileAIModel(
        eligibleModels,
        capturedGen,
        capturedConsentGen,
        capturedResetGen,
        undefined,
        latestManifest,
      );
      assertInferenceAllowed();
      effectiveModel = reconciled ?? this.resolveEffectiveModel(preferences, eligibleModels, latestManifest);
    } else {
      const eligibleFallback = AI_MODEL_OPTIONS.filter(
        model => !hidden.has(model.id.toLowerCase()) && !nonVision.has(model.id.toLowerCase()),
      );
      if (hidden.has(preferences.aiModel.toLowerCase()) || nonVision.has(preferences.aiModel.toLowerCase())) {
        if (eligibleFallback.length === 0) {
          throw new AIError(connection.mode === 'chatgpt_oauth' ? 'plan_ineligible' : 'refusal');
        }
        effectiveModel = pickPreferredAIModel(eligibleFallback, undefined, latestManifest);
      } else {
        effectiveModel = preferences.aiModel;
      }
    }
    const knownModels = loadedCache
      ? loadedCache.models.filter(model => !hidden.has(model.id.toLowerCase()) && !nonVision.has(model.id.toLowerCase()))
      : AI_MODEL_OPTIONS.filter(model => !hidden.has(model.id.toLowerCase()) && !nonVision.has(model.id.toLowerCase()));
    const isEffectiveModelAllowedNow = () => {
      const currentManifest = this.getActiveAIModelManifest();
      const lower = effectiveModel.toLowerCase();
      return (
        !currentManifest.hidden_models.some(id => id.toLowerCase() === lower)
        && !currentManifest.non_vision_models.some(id => id.toLowerCase() === lower)
      );
    };
    const canSend = () =>
      !this.closed
      && this.resetDepth === 0
      && this.pendingCredentialMutations === 0
      && this.credentialGeneration === capturedGen
      && this.aiConsentGeneration === capturedConsentGen
      && this.dataResetGeneration === capturedResetGen
      && isEffectiveModelAllowedNow();
    const provider = this.deps.aiProviderFactory?.(connection.token, connection.mode)
      ?? new OpenAIResponsesProvider({
        authMode: connection.mode,
        getAccessToken: async tokenSignal => {
          if (!canSend()) return null;
          if (connection.mode === 'api_key') {
            const key = await this.credentials.getApiKey();
            return canSend() ? key : null;
          }
          return this.resolveValidOAuthAccessToken(false, capturedGen, tokenSignal, capturedConsentGen, capturedResetGen);
        },
        onAuthExpiredRetry:
          connection.mode === 'chatgpt_oauth'
            ? tokenSignal => {
                if (!canSend()) return Promise.resolve(null);
                return this.resolveValidOAuthAccessToken(true, capturedGen, tokenSignal, capturedConsentGen, capturedResetGen);
              }
            : undefined,
        canSendRequest: canSend,
        authAbortSignal,
        knownModels,
        fetch: this.deps.aiFetch,
      });
    const searchOff = async (query: string, searchSignal: AbortSignal, onStart: () => void) => {
      const current = await this.getPreferences();
      assertInferenceAllowed();
      if (!current.aiConsentAccepted || !isEffectiveModelAllowedNow()) throw new AIError('refusal');
      if (searchSignal.aborted) throw new AIError('timeout');
      if (!current.allowAIProductSearch || productSearchSignal.aborted) return null;
      const request = new AbortController();
      const cancel = () => request.abort();
      productSearchSignal.addEventListener('abort', cancel, { once: true });
      searchSignal.addEventListener('abort', cancel, { once: true });
      try {
        onStart();
        const products = await this.searchOpenFoodFacts(query, { signal: request.signal });
        assertInferenceAllowed();
        return productSearchSignal.aborted ? null : products.map(product => product.food);
      } catch (error) {
        // Sign-out and AI revocation end the whole draft. An OFF opt-out only ends this lookup.
        assertInferenceAllowed();
        if (error instanceof OffLookupError) return null;
        throw error;
      } finally {
        productSearchSignal.removeEventListener('abort', cancel);
        searchSignal.removeEventListener('abort', cancel);
      }
    };
    return { provider, model: effectiveModel, knownModels, ...(preferences.allowAIProductSearch ? { searchOff } : {}) };
  }
  async captureMealWithAI(input: DraftCaptureInput): Promise<MealDraftProposal> {
    const started = Date.now();
    const generation = ++this.draftGeneration;
    const previous = this.activeDraft;
    try {
      const date = isoDateSchema.parse(input.date ?? localDate());
      if (this.confirmingDraft || (input.revision && (!previous || previous.date !== date ||
          previous.meal !== input.meal || !input.text.trim() || input.imageDataUrl))) throw new AIError('malformed_output');
      const [connection, preferences] = await Promise.all([
        this.connectedProvider(input.signal),
        this.getPreferences(),
      ]);
      const availableMeals = input.availableMeals ?? mealsForDay(preferences.mealSections, [], [input.meal]);
      const activity: DraftActivity[] = [];
      const options = {
        ...input, availableMeals, ...connection, catalog: this.deps.catalog,
        onActivity: (event: DraftActivity) => {
          const last = activity.at(-1);
          if (event.kind === 'search' && last?.kind === 'search' && last.rows.some(row => !row.candidates)) activity.pop();
          activity.push(event);
          if (generation === this.draftGeneration && !input.signal?.aborted) input.onActivity?.([...activity]);
        },
      };
      const base = input.revision ? previous : null;
      const proposal = base ? await reviseMealDraft(options, base.proposal) : await captureMealDraft(options);
      if (generation !== this.draftGeneration || input.signal?.aborted || this.activeDraft !== previous || this.confirmingDraft) throw new AIError('timeout');
      const imageDataUrl = input.revision ? base?.imageDataUrl : input.imageDataUrl;
      this.activeDraft = {
        ...base, proposal, before: base?.proposal ?? null, meal: proposal.meal, date,
        turns: [...(base?.turns ?? []), { text: input.text, activity, elapsedMs: Math.max(0, Date.now() - started) }],
        ...(imageDataUrl ? { imageDataUrl } : {}),
        ...(input.sourcePhotoDraftId ? { sourcePhotoDraftId: input.sourcePhotoDraftId } : {}),
      };
      this.changed();
      return proposal;
    } catch (error) { throw error instanceof AIError ? error : new AIError(input.signal?.aborted ? 'timeout' : 'malformed_output'); }
  }
  reviseActiveDraft(text: string, signal?: AbortSignal) {
    const draft = this.activeDraft;
    if (!draft) return Promise.reject(new AIError('malformed_output'));
    return this.captureMealWithAI({ meal: draft.meal, date: draft.date, text, revision: true, ...(signal ? { signal } : {}) });
  }
  getActiveDraft() { return this.activeDraft; }
  setActiveDraftMeal(meal: string): void {
    const draft = this.activeDraft;
    if (!draft) throw new Error('No active draft');
    if (this.confirmingDraft) throw new Error('The draft is being confirmed');
    const trimmed = meal.trim();
    if (!trimmed) throw new Error('Choose a meal');
    if (draft.meal === trimmed) return;
    const { requested_meal: _removedRequestedMeal, ...restProposal } = draft.proposal;
    void _removedRequestedMeal;
    this.activeDraft = {
      ...draft,
      meal: trimmed,
      proposal: { ...restProposal, meal: trimmed },
    };
    this.draftGeneration++;
    this.changed();
  }
  async answerDraftQuestion(questionId: string, optionId: string): Promise<MealDraftProposal | null> {
    const draft = this.activeDraft; if (!draft || this.confirmingDraft) return draft?.proposal ?? null;
    const proposal = await applyClarifyingAnswer(draft.proposal, questionId, optionId, this.deps.catalog);
    if (this.activeDraft !== draft) return this.activeDraft?.proposal ?? null;
    this.activeDraft = { ...draft, proposal }; this.changed(); return proposal;
  }
  private draftTotals(items: MealDraftProposal['items']) {
    const totals = sumNutrients(items.map(item => item.nutrients));
    for (const key of nutrientKeys) totals.unknownCount[key] = items.reduce((count, item) => count + item.unknownCount[key], 0);
    return totals;
  }
  updateDraftItemQuantity(itemIndex: number, quantity: Quantity): void {
    const draft = this.activeDraft;
    if (!draft) throw new Error('No active draft');
    if (this.confirmingDraft) throw new Error('The draft is being confirmed');
    if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= draft.proposal.items.length) throw new Error('Draft item not found');
    if (!Number.isFinite(quantity.amount) || quantity.amount <= 0) throw new Error('Enter an amount greater than zero');
    const item = draft.proposal.items[itemIndex]!;
    const nutrients = calculateNutrition(item.food, quantity);
    const { unknownCount } = sumNutrients([nutrients]);
    const updated = { ...item, quantity, nutrients, unknownCount, portion_certainty: 'stated' as const, estimate_range: null };
    const items = [...draft.proposal.items]; items[itemIndex] = updated;
    const manualQuantities = { ...(draft.proposal.manual_quantities ?? {}), [String(itemIndex)]: quantity };
    this.activeDraft = { ...draft, proposal: { ...draft.proposal, items, manual_quantities: manualQuantities, totals: this.draftTotals(items) } };
    this.draftGeneration++; this.changed();
  }
  async saveActiveDraftAsMeal(name: string): Promise<MealTemplate> {
    if (!name.trim()) throw new Error('Enter a meal name');
    const draft = this.activeDraft;
    if (!draft?.proposal.items.length) throw new Error('No active draft items');
    const ingredients = draft.proposal.items.map(({ food, quantity }) => ({ food, quantity }));
    return this.saveMealTemplate({ name: name.trim(), ingredients });
  }
  removeDraftItem(itemId: string): void {
    const draft = this.activeDraft; if (!draft || this.confirmingDraft) return;
    const index = /^\d+$/.test(itemId) ? Number(itemId) : draft.proposal.items.findIndex(item => item.food.id === itemId);
    const items = draft.proposal.items.filter((_, itemIndex) => itemIndex !== index);
    if (items.length === draft.proposal.items.length) return;
    const proposal = draft.proposal;
    let baseItems = proposal.base_items;
    let questions = proposal.clarifying_questions;
    const nextManual: Record<string, Quantity> = {};
    for (const [key, qty] of Object.entries(proposal.manual_quantities ?? {})) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx === index) continue;
      nextManual[String(idx > index ? idx - 1 : idx)] = qty;
    }
    if (index < baseItems.length) {
      baseItems = baseItems.filter((_, baseIndex) => baseIndex !== index);
      questions = questions.filter(question => !question.options.some(option => option.effect.targetItemIndex === index))
        .map(question => ({ ...question, options: question.options.map(option => ({ ...option, effect: {
          ...option.effect, ...(option.effect.targetItemIndex !== undefined && option.effect.targetItemIndex > index
            ? { targetItemIndex: option.effect.targetItemIndex - 1 } : {}),
        } })) }));
    } else {
      let addedIndex = baseItems.length;
      questions = questions.filter(question => {
        const effect = question.options.find(option => option.id === proposal.answers[question.id])?.effect;
        return effect?.kind !== 'add_food' || addedIndex++ !== index;
      });
    }
    // If only clarification additions remain, freeze those as the reviewed starting point.
    if (!baseItems.length) { baseItems = items; questions = []; }
    const answers = Object.fromEntries(Object.entries(proposal.answers).filter(([id]) => questions.some(question => question.id === id)));
    const { manual_quantities: _removedManual, ...restProposal } = proposal;
    void _removedManual;
    this.activeDraft = items.length ? { ...draft, proposal: { ...restProposal, items, base_items: baseItems,
      ...(Object.keys(nextManual).length ? { manual_quantities: nextManual } : {}),
      totals: this.draftTotals(items), answers, clarifying_questions: questions } } : null;
    this.draftGeneration++; this.changed();
  }
  discardActiveDraft(): void { this.draftGeneration++; this.activeDraft = null; this.changed(); }
  private async saveConfirmedDraftToLibrary(library: LibraryRepo, entries: DiaryEntrySnapshot[]) {
    const hasEstimates = entries.some(entry => entry.food.provenance_kind === 'ai_estimate');
    const customFoods = hasEstimates ? await library.listCustomFoods() : [];
    const customById = new Map(customFoods.map(food => [food.id, food]));
    const customByDefinition = new Map(customFoods.map(food => [customFoodDefinition(food), food]));
    const createdCustomFoods: FoodRecord[] = [];

    for (const { food, quantity } of entries) {
      const stored = customById.get(food.id);
      // Catalog snapshots can contain personal units that are stored separately.
      if (food.provenance_kind !== 'ai_estimate' ||
        (stored && customFoodDefinition({ ...food, units: stored.units }) === customFoodDefinition(stored))) {
        continue;
      }
      const resolved = resolveQuantityToBasis(food, quantity);
      const estimate = {
        ...food,
        serving_g: food.serving_g ?? (resolved.unit === 'g' && resolved.amount > 0 ? resolved.amount : null),
        serving_ml: food.serving_ml ?? (resolved.unit === 'ml' && resolved.amount > 0 ? resolved.amount : null),
      };
      const definition = customFoodDefinition(estimate);
      let savedFood = customByDefinition.get(definition);
      if (!savedFood) {
        savedFood = await library.upsertCustomFood({ ...estimate, id: generateId() });
        customByDefinition.set(definition, savedFood);
        createdCustomFoods.push(savedFood);
      }
    }
    return { createdCustomFoods };
  }

  confirmActiveDraft(idempotencyPrefix = generateId()): Promise<DiaryEntrySnapshot[]> {
    if (this.confirmingDraft) return this.confirmingDraft;
    const draft = this.activeDraft; if (!draft) return Promise.resolve([]);
    const confirmation = this.trackDiaryOp(async (confirmGen) => {
      const { entries, newlyConfirmed, deletedPhotoDraft, createdCustomFoods } = await this.deps.userDb.withTransactionAsync(async tx => {
        const library = new LibraryRepo(tx);
        const entries: DiaryEntrySnapshot[] = [];
        const newlyConfirmed: DiaryEntrySnapshot[] = [];
        for (const [index, item] of draft.proposal.items.entries()) {
          const aggregate = this.draftTotals([item]);
          const snapshot = this.snapshot({ food: item.food, quantity: item.quantity, meal: draft.meal, date: draft.date,
            idempotencyKey: `${idempotencyPrefix}:${index}` }, aggregate);
          const result = await this.confirmEntryInTx(tx, { ...snapshot, provenance_kind: item.provenance_kind,
            portion_certainty: item.portion_certainty,
            estimate_range: item.estimate_range ? { min_g: item.estimate_range.min_g, max_g: item.estimate_range.max_g } : null });
          entries.push(result.entry);
          if (result.changed) newlyConfirmed.push(result.entry);
        }

        const libraryChanges = await this.saveConfirmedDraftToLibrary(library, newlyConfirmed);
        const deletedPhotoDraft = draft.sourcePhotoDraftId
          ? await new PhotoDraftRepo(tx).deleteDraft(draft.sourcePhotoDraftId)
          : null;
        return { entries, newlyConfirmed, deletedPhotoDraft, ...libraryChanges };
      });
      if (!this.isLifecycleCurrent(confirmGen)) return entries;
      if (this.activeDraft === draft) this.activeDraft = null;
      if (newlyConfirmed.length) {
        this.setUndoAction({
          label: `Added ${newlyConfirmed.length} ${newlyConfirmed.length === 1 ? 'item' : 'items'} to ${draft.meal}`,
          draftEntries: newlyConfirmed,
          kind: 'add',
          date: draft.date,
          meal: draft.meal,
          run: async () => {
            await this.deps.userDb.withTransactionAsync(async tx => {
              const diary = new DiaryRepo(tx);
              const library = new LibraryRepo(tx);
              for (const entry of newlyConfirmed) await diary.deleteEntry(entry.id);
              if (deletedPhotoDraft) {
                await new PhotoDraftRepo(tx).saveDraft(deletedPhotoDraft);
              }
              if (createdCustomFoods.length) {
                const pins = await tx.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryVisualPins');
                const pinnedIds: string[] = pins ? JSON.parse(pins.value_json) : [];
                for (const createdFood of createdCustomFoods) {
                  if (pinnedIds.includes(foodKey(createdFood))) continue;
                  const currentFood = await library.getCustomFood(createdFood.id);
                  if (JSON.stringify(currentFood) !== JSON.stringify(createdFood)) continue;
                  const units = await library.listUserFoodUnits(foodKey(createdFood));
                  if (!units.length) await library.deleteCustomFood(createdFood.id);
                }
              }
            });
          },
          afterCommit: async () => {
            await Promise.all(
              newlyConfirmed.map(entry => this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryDeleted(entry.id, canCommit), confirmGen)),
            );
          },
        });
      }
      this.publishAdd(newlyConfirmed, false, ['photos']);
      await Promise.all(
        newlyConfirmed.map(entry => this.enqueueEntryHealthSync(entry.id, canCommit => this.healthEngine.syncEntryConfirmed(entry, canCommit), confirmGen)),
      );
      return entries;
    }).finally(() => { this.confirmingDraft = null; });
    this.confirmingDraft = confirmation; return confirmation;
  }
  async extractLabelFromImage(imageDataUrl: string, signal?: AbortSignal): Promise<NutritionLabelExtraction> {
    try {
      const connection = await this.connectedProvider(signal);
      return await extractNutritionLabel({ ...connection, imageDataUrl, ...(signal ? { signal } : {}) });
    } catch (error) { throw error instanceof AIError ? error : new AIError(signal?.aborted ? 'timeout' : 'network'); }
  }
  async saveGoal(input: Omit<GoalPeriod, 'id' | 'effective_from_date'>, date = localDate()) {
    // A same-day edit replaces today's period atomically, never creating duplicate dates.
    await this.deps.userDb.withTransactionAsync(async tx => {
      const goals = new GoalsRepo(tx);
      const sameDay = (await goals.listGoalPeriods()).find(goal => goal.effective_from_date === date);
      await goals.upsertGoalPeriod({ ...input, id: sameDay?.id ?? generateId(), effective_from_date: date });
    });
    this.changed('goals');
  }
  async weighIn(weightKg: number, date = localDate(), measuredAt?: string) {
    isoDateSchema.parse(date);
    const resolvedMeasuredAt = measuredAt ?? (date === localDate() ? new Date().toISOString() : new Date(`${date}T12:00:00`).toISOString());
    await this.deps.goals.recordWeighIn({ id: generateId(), measured_at: resolvedMeasuredAt, date,
      weight_kg: weightKg, source: 'manual', external_source_id: null }); this.changed('weight');
  }
  async progress(range: number, end = localDate()) {
    const safeRange = Math.max(0, Math.floor(range));
    const start = shiftDate(end, 1 - safeRange);
    const today = localDate();
    const statsEnd = end > today ? today : end;
    const [days, goals, weighIns] = await Promise.all([
      safeRange > 0 ? this.deps.diary.listDailyTotals(start, end) : Promise.resolve([]),
      this.deps.goals.listGoalPeriods(),
      this.deps.goals.listWeighIns(),
    ]);
    const total = sumNutrients(days.flatMap(day => day.nutrients ? [day.nutrients] : []));
    const unknownCount = sumNutrients([]).unknownCount;
    for (const day of days) {
      for (const key of nutrientKeys) unknownCount[key] += day.unknownCount[key];
    }
    return {
      completeDays: days.length,
      excludedDays: safeRange - days.length,
      averages: total.nutrients ? scaleNutrients(total.nutrients, 1 / days.length) : null,
      unknownCount,
      trend: calculateWeightTrend(weighIns),
      daily: safeRange > 0 ? this.buildDailySeries(start, safeRange, days, goals) : [],
      targetGoal: getActiveGoalForDate(goals, statsEnd),
    };
  }
  async installPack(
    handle: SqlDatabase,
    path: string,
    priority = 100,
    options?: { preserveExistingSettings?: boolean; expectedResetGeneration?: number },
  ) {
    let meta: Awaited<ReturnType<typeof validatePackDatabase>>;
    try {
      meta = await validatePackDatabase(handle);
    } catch (error) {
      await handle.closeAsync().catch(() => {});
      throw error;
    }
    return this.withPackLock(meta.pack_id, async () => {
      let swapped = false;
      try {
        if (
          options?.expectedResetGeneration !== undefined
          && options.expectedResetGeneration !== this.dataResetGeneration
        ) {
          throw new Error('Download cancelled');
        }
        const count = await handle.getFirstAsync<{ count: number }>('SELECT count(*) AS count FROM foods');
        const existing = (await this.deps.packs.listInstalledPacks()).find(pack => pack.pack_id === meta.pack_id);
        const hasExistingFile = Boolean(existing?.file_path);
        const effectivePriority = options?.preserveExistingSettings && existing ? existing.priority : priority;
        // Restored backup placeholders have an empty file_path and enabled=false; enable them when re-downloaded.
        const effectiveEnabled = options?.preserveExistingSettings && existing && hasExistingFile ? existing.enabled : true;
        if (!Number.isFinite(effectivePriority)) throw new Error('Pack priority must be finite');
        const adapter = new SqlitePackAdapter(handle, meta, effectivePriority);
        await this.deps.userDb.withTransactionAsync(async (tx) => {
          const txPacks = new PacksRepo(tx);
          await txPacks.registerPack(meta, path, { priority: effectivePriority, enabled: effectiveEnabled });
          const prefs = await readPreferences(tx);
          if (prefs.dismissedBundledPackIds.includes(meta.pack_id)) {
            await writePreferences(tx, {
              dismissedBundledPackIds: prefs.dismissedBundledPackIds.filter(id => id !== meta.pack_id),
            });
          }
        });
        await this.deps.catalog.commitPreparedPack(meta.pack_id, adapter, meta, effectiveEnabled);
        swapped = true;
        if (existing?.file_path && existing.file_path !== path) {
          await this.deps.onDeletePackFile?.(existing.file_path, path).catch(() => {});
        }
        this.foodCounts.set(meta.pack_id, count?.count ?? 0);
        this.changed('packs', 'preferences');
        return meta;
      } catch (error) {
        if (!swapped) await handle.closeAsync().catch(() => {});
        throw error;
      }
    });
  }
  async uninstallPack(packId: string): Promise<{ removedFilePath: string | null }> {
    return this.withPackLock(packId, async () => {
      const existing = (await this.deps.packs.listInstalledPacks()).find(pack => pack.pack_id === packId);
      await this.deps.catalog.unmountPack(packId);
      await this.deps.packs.removePack(packId);
      this.foodCounts.delete(packId);
      if (DEFAULT_BUNDLED_PACKS.some(def => def.packId === packId)) {
        const prefs = await readPreferences(this.deps.userDb);
        if (!prefs.dismissedBundledPackIds.includes(packId)) {
          await writePreferences(this.deps.userDb, {
            dismissedBundledPackIds: [...prefs.dismissedBundledPackIds, packId],
          });
        }
      }
      if (existing?.file_path) {
        await this.deps.onDeletePackFile?.(existing.file_path).catch(() => {});
      }
      this.changed('packs', 'preferences');
      return { removedFilePath: existing?.file_path ?? null };
    });
  }
  async listPacks() {
    return (await this.deps.packs.listInstalledPacks()).map(pack => ({ ...pack,
      mounted: this.deps.catalog.listMountedPacks().some(item => item.packId === pack.pack_id),
      foodCount: this.foodCounts.get(pack.pack_id) ?? null }));
  }
  async setPackEnabled(id: string, enabled: boolean) {
    return this.withPackLock(id, async () => {
      await this.deps.catalog.setPackEnabled(id, enabled);
      this.changed('packs');
    });
  }
  async setPackPriority(id: string, priority: number) {
    return this.withPackLock(id, async () => {
      await this.deps.catalog.setPackPriority(id, priority);
      this.changed('packs');
    });
  }
  async exportJson() { return JSON.stringify(await exportBundle(this.deps.userDb), null, 2); }
  async exportDiaryCsv(): Promise<string> { return formatDiaryCsv(await this.deps.diary.listDiaryDays()); }
  async exportWeightCsv(): Promise<string> { return formatWeightTrendsCsv(calculateWeightTrend(await this.deps.goals.listWeighIns())); }
  previewRestore(json: string) {
    const bundle = parseExportBundle(JSON.parse(json));
    for (const recipe of bundle.meals) {
      for (const ingredient of recipe.ingredients) calculateNutrition(ingredient.food, ingredient.quantity);
    }
    for (const batch of bundle.recipe_batches) {
      for (const ingredient of batch.ingredients) calculateNutrition(ingredient.food, ingredient.quantity);
    }
    const { goals, dropped } = deduplicateGoalPeriods(bundle.goal_periods);
    return { bundle, days: bundle.diary_days.length, entries: bundle.diary_days.reduce((sum, day) => sum + day.entries.length, 0),
      foods: bundle.custom_foods.length, packs: bundle.packs.length, goals: goals.length, droppedDuplicateGoals: dropped,
      weighIns: bundle.weigh_ins.length, waterLogs: bundle.water_logs.length };
  }
  async restoreJson(json: string, mode: 'merge' | 'replace'): Promise<{ packErrors: string[] }> {
    const { bundle } = this.previewRestore(json);
    let previousFilePaths: string[] = [];
    if (mode === 'replace') {
      this.resetDepth++;
      this.dataResetGeneration++;
      this.invalidateAIConsent();
      this.invalidateModelDiscovery({ clearCache: true });
      this.notifyDataReset();
      try {
        await this.waitForActivePackOps();
        await this.waitForActiveDiaryAndHealthOps();
        await this.credentialOpChain.catch(() => {});
        previousFilePaths = (await this.deps.packs.listInstalledPacks()).map(pack => pack.file_path).filter(Boolean);
        await restoreBundle(this.deps.userDb, bundle, { mode });
      } finally {
        this.resetDepth--;
      }
    } else {
      await restoreBundle(this.deps.userDb, bundle, { mode });
    }
    // Retire legacy starter pack metadata when running with app bundled-pack policy.
    if (this.deps.resolveBundledPack) {
      await this.deps.packs.removePack(DEPRECATED_STARTER_PACK_ID);
    }
    const packErrors: string[] = [];
    if (mode === 'replace') {
      this.activeDraft = null;
      this.draftGeneration++;
      this.setUndoAction(null);
      await this.deps.catalog.close();
      this.foodCounts.clear();
      if (this.deps.onDeletePackFile) {
        await Promise.all(previousFilePaths.map(filePath => this.deps.onDeletePackFile!(filePath).catch(() => {})));
      }
      this.refresh();
      if (this.deps.resolveBundledPack) {
        const installed = await this.deps.packs.listInstalledPacks();
        const mountedIds = new Set<string>();
        const tryRemount = async (packId: string, priority: number, enabled = true) => {
          let bundledPack: { db: SqlDatabase; filePath: string } | null = null;
          try {
            bundledPack = await this.deps.resolveBundledPack!(packId);
          } catch (error) {
            packErrors.push(`${packId}: ${error instanceof Error ? error.message : 'Could not load bundled pack'}`);
            return false;
          }
          if (!bundledPack) return false;
          try {
            await this.installPack(bundledPack.db, bundledPack.filePath, priority);
            if (!enabled) await this.setPackEnabled(packId, false);
            return true;
          } catch (error) {
            packErrors.push(`${packId}: ${error instanceof Error ? error.message : 'Could not mount bundled pack'}`);
            return false;
          }
        };
        for (const pack of installed) {
          if (pack.pack_id === DEPRECATED_STARTER_PACK_ID) {
            await this.deps.packs.removePack(pack.pack_id);
            continue;
          }
          if (pack.file_path) continue;
          const mounted = await tryRemount(pack.pack_id, pack.priority, pack.enabled);
          if (mounted) mountedIds.add(pack.pack_id);
        }
        for (const def of DEFAULT_BUNDLED_PACKS) {
          if (!mountedIds.has(def.packId)) {
            await tryRemount(def.packId, def.priority);
          }
        }
      }
      return { packErrors };
    }
    this.setUndoAction(null); this.refresh();
    return { packErrors };
  }
  async deleteLocalData(options?: { clearSandboxExports?: (() => Promise<void>) | undefined }): Promise<void> {
    this.invalidateCredentials();
    this.invalidateAIConsent();
    this.activeDraft = null;
    this.setUndoAction(null);
    await this.restoreJson(
      JSON.stringify({
        schema_version: 2,
        exported_at: new Date().toISOString(),
        diary_days: [],
        custom_foods: [],
        meals: [],
        recipe_batches: [],
        goal_periods: [],
        weigh_ins: [],
        packs: [],
        water_logs: [],
        user_food_units: [],
        custom_food_barcodes: [],
        learned_portions: [],
      }),
      'replace',
    );
    if (this.deps.offCacheDb) {
      await this.deps.offCacheDb.runAsync('DELETE FROM off_products').catch(() => undefined);
    }
    await options?.clearSandboxExports?.();
    await this.disconnectAI();
  }
  async close() {
    this.closed = true;
    this.abortActiveAIRequests();
    this.dataResetGeneration++;
    this.clearUndoTimer();
    await this.waitForActivePackOps();
    await this.waitForActiveDiaryAndHealthOps();
    this.draftGeneration++; await this.deps.catalog.close();
    await this.deps.offCacheDb?.closeAsync(); await this.deps.userDb.closeAsync();
  }
}
