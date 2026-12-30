import { normalizeBarcode } from '../domain';
import type { FoodRecord, FoodUnit, MealTemplate, PackMeta } from '../domain';
import type { SqlDatabase } from '../storage/driver';
import { LibraryRepo } from '../storage/repos/libraryRepo';
import { PacksRepo } from '../storage/repos/packsRepo';
import { foodKey, GLOBAL_FOOD_UNITS_KEY } from '../storage/repos/shared';
import { parseCalorieQuery } from './calorieQuery';
import {
  classifyQueryTokens,
  MergedVocabIndex,
  normalizeSearchText,
  type ExpandedToken,
  type VocabEntry,
} from './fuzzyVocab';
import { parseNutrientIntentQuery, type NutrientIntentQuery } from './intentQuery';
import { parseQuantityQuery, type ParsedQuantityQuery } from './quantityQuery';
import { demoteDuplicateNames, mergeFoodUnits, preferredPreparation, rankCandidates } from './ranker';
import { buildFtsMatchClause, SqlitePackAdapter, type PackSearchPlan } from './sqlitePackAdapter';
import type { CatalogSearchResult, SearchCandidate, SearchOptions } from './types';
import { UserLibraryAdapter } from './userLibraryAdapter';

export interface MountedPack {
  packId: string;
  meta: PackMeta;
  priority: number;
  enabled: boolean;
}

function escapeFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function formatCorrectedQuery(
  base: string,
  quantityQuery: ParsedQuantityQuery | null,
  intentQuery: NutrientIntentQuery | null,
): string {
  const withQuantity = quantityQuery
    ? quantityQuery.position === 'leading'
      ? `${quantityQuery.rawQuantityText} ${base}`
      : `${base} ${quantityQuery.rawQuantityText}`
    : base;
  return intentQuery && intentQuery.intentClauses.length > 0
    ? `${withQuantity} ${intentQuery.intentClauses.join(' ')}`
    : withQuantity;
}

/** Gently lifts foods the user has logged before without overriding matchClass/packPriority. */
function historyBoostFor(stats: { useCount: number; lastUsedAt: string } | undefined, nowMs: number): number {
  if (!stats || stats.useCount <= 0) return 0;
  const freq = Math.min(4, Math.log2(stats.useCount + 1) * 1.4);
  const lastMs = Date.parse(stats.lastUsedAt);
  if (!Number.isFinite(lastMs)) return freq;
  const ageDays = Math.max(0, (nowMs - lastMs) / 86_400_000);
  const recency = ageDays <= 7 ? 1.5 : ageDays <= 30 ? 0.8 : 0.2;
  return freq + recency;
}

export class FoodSourceRegistry {
  readonly userLibrary: UserLibraryAdapter;
  private readonly packs = new Map<string, { adapter: SqlitePackAdapter; meta: PackMeta; enabled: boolean }>();
  private readonly library: LibraryRepo;
  private readonly installed: PacksRepo;
  private vocabVersion = 0;
  private mergedVocab: MergedVocabIndex | null = null;
  private mergedVocabPromise: Promise<MergedVocabIndex> | null = null;

  constructor(userDb: SqlDatabase) {
    this.userLibrary = new UserLibraryAdapter(userDb);
    this.library = new LibraryRepo(userDb);
    this.installed = new PacksRepo(userDb);
  }

  private invalidateVocab(): void {
    this.vocabVersion++;
    this.mergedVocab = null;
    this.mergedVocabPromise = null;
  }

  private async getMergedVocab(enabledPacks: readonly SqlitePackAdapter[]): Promise<MergedVocabIndex> {
    if (this.mergedVocab && this.mergedVocab.version === this.vocabVersion) {
      return this.mergedVocab;
    }
    if (this.mergedVocabPromise) return this.mergedVocabPromise;
    const buildVersion = this.vocabVersion;
    const promise = (async () => {
      const chunks = await Promise.all(
        enabledPacks.map(async (pack) => {
          const vocab = await pack.loadVocab().catch(() => [] as VocabEntry[]);
          const foodCount = await pack.getFoodCount().catch(() => 0);
          return { vocab, foodCount };
        }),
      );
      const flat: VocabEntry[] = [];
      let totalFoodCount = 0;
      for (const chunk of chunks) {
        totalFoodCount += chunk.foodCount;
        for (const item of chunk.vocab) flat.push(item);
      }
      const index = new MergedVocabIndex(flat, buildVersion, totalFoodCount);
      if (this.vocabVersion === buildVersion) {
        this.mergedVocab = index;
      }
      return index;
    })();
    this.mergedVocabPromise = promise.finally(() => {
      if (this.mergedVocabPromise === promise) this.mergedVocabPromise = null;
    });
    return promise;
  }

  /** Takes ownership of a separately opened read-only handle after validation succeeds. */
  async mountPack(packId: string, db: SqlDatabase, priority = 100): Promise<void> {
    if (!Number.isFinite(priority)) throw new Error('Pack priority must be finite');
    if (this.packs.has(packId)) throw new Error(`Pack already mounted: ${packId}`);
    const adapter = await SqlitePackAdapter.create(db, priority);
    const meta = await adapter.getMeta();
    if (meta.pack_id !== packId) throw new Error('Pack id does not match its metadata');
    if (this.packs.has(packId)) {
      await adapter.close();
      throw new Error(`Pack already mounted: ${packId}`);
    }
    this.packs.set(packId, { adapter, meta, enabled: true });
    this.invalidateVocab();
  }

  /** Atomically swaps in a pre-validated adapter and closes any previous adapter for the same pack_id. */
  async commitPreparedPack(packId: string, adapter: SqlitePackAdapter, meta: PackMeta, enabled: boolean): Promise<void> {
    if (meta.pack_id !== packId) throw new Error('Pack id does not match its metadata');
    const previous = this.packs.get(packId);
    this.packs.set(packId, { adapter, meta, enabled });
    this.invalidateVocab();
    if (previous) {
      await previous.adapter.close().catch(() => {});
    }
  }

  async unmountPack(packId: string): Promise<void> {
    const pack = this.packs.get(packId);
    if (pack) {
      this.packs.delete(packId);
      this.invalidateVocab();
      await pack.adapter.close();
    }
  }

  async setPackEnabled(packId: string, enabled: boolean): Promise<void> {
    const pack = this.packs.get(packId);
    if (!pack) throw new Error(`Pack is not mounted: ${packId}`);
    await this.installed.setPackEnabled(packId, enabled);
    pack.enabled = enabled;
    this.invalidateVocab();
  }

  async setPackPriority(packId: string, priority: number): Promise<void> {
    if (!Number.isFinite(priority)) throw new Error('Pack priority must be finite');
    const pack = this.packs.get(packId);
    if (!pack) throw new Error(`Pack is not mounted: ${packId}`);
    await this.installed.setPackPriority(packId, priority);
    pack.adapter.priority = priority;
  }

  listMountedPacks(): MountedPack[] {
    return [...this.packs]
      .map(([packId, pack]) => ({ packId, meta: { ...pack.meta }, enabled: pack.enabled, priority: pack.adapter.priority }))
      .sort((a, b) => a.priority - b.priority || a.packId.localeCompare(b.packId));
  }

  private async personalUnits(food: FoodRecord): Promise<FoodRecord> {
    return { ...food, units: mergeFoodUnits(food.units, await this.library.listUserFoodUnits(foodKey(food))) };
  }

  /**
   * Fair round-robin sample foods across enabled packs (respecting priority order),
   * refilling from packs that still have eligible rows so small/filtered packs never underfill
   * or exclude lower-priority packs.
   */
  async listSampleFoods(limit = 20, options: { mealOnly?: boolean } = {}): Promise<FoodRecord[]> {
    if (!Number.isInteger(limit) || limit < 1) return [];
    const enabledPacks = [...this.packs.values()]
      .filter((pack) => pack.enabled)
      .sort((a, b) => a.adapter.priority - b.adapter.priority || a.adapter.sourceId.localeCompare(b.adapter.sourceId))
      .map((pack) => pack.adapter);
    if (enabledPacks.length === 0) return [];

    // Fetch up to `limit` eligible rows per pack in parallel (fast rowid-ordered scan, capped cleanly).
    const lists = await Promise.all(
      enabledPacks.map((pack) => pack.listSampleFoods(limit, options).catch(() => [] as FoodRecord[])),
    );
    const cursors = lists.map(() => 0);
    const combined: FoodRecord[] = [];
    const seen = new Set<string>();

    // Round-robin merge across priority-ordered packs until `limit` is filled or all packs exhaust.
    let madeProgress = true;
    while (combined.length < limit && madeProgress) {
      madeProgress = false;
      for (let i = 0; i < lists.length && combined.length < limit; i++) {
        const list = lists[i]!;
        while (cursors[i]! < list.length) {
          const candidate = list[cursors[i]!]!;
          cursors[i]! += 1;
          const key = foodKey(candidate);
          if (seen.has(key)) continue;
          seen.add(key);
          combined.push(candidate);
          madeProgress = true;
          break;
        }
      }
    }

    const unitsByKey = await this.library.listUserFoodUnitsForKeys(combined.map((food) => foodKey(food)));
    return combined.map((food) => {
      const personal = unitsByKey.get(foodKey(food));
      return personal?.length ? { ...food, units: mergeFoodUnits(food.units, personal) } : food;
    });
  }

  /**
   * Expands literal tokens WITHOUT overwriting them. Compound join/split forms
   * ("mc donalds" -> "mcdonald", "pavbhaji" -> "pav bhaji") are returned separately as
   * optional alternate FTS clauses so literal queries like "Base Land" never vanish.
   */
  private buildTokenExpansions(
    tokens: readonly string[],
    vocab: MergedVocabIndex,
    allowFuzzy: boolean,
  ): {
    expanded: ExpandedToken[];
    alternateExpandedSets: ExpandedToken[][];
    correctedBase: string | null;
  } {
    const expanded: ExpandedToken[] = [];
    let anyCorrection = false;
    const correctedWords: string[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      const exp = vocab.expandToken(tok, {
        isLast: i === tokens.length - 1,
        allowFuzzy,
      });
      expanded.push({ ...exp, weight: vocab.tokenWeight(exp) });
      if (exp.correction) {
        anyCorrection = true;
        correctedWords.push(exp.correction);
      } else {
        correctedWords.push(tok);
      }
    }

    // Build optional compound join/split alternative token lists only when fuzzy/smart expansion is enabled.
    const alternateExpandedSets: ExpandedToken[][] = [];
    if (allowFuzzy && vocab.size > 0) {
      const compoundTokens: string[] = [];
      let changed = false;
      for (let i = 0; i < tokens.length; i++) {
        const curr = tokens[i]!;
        const next = tokens[i + 1];
        if (next && vocab.freq(curr) < 5) {
          const joined = vocab.joinPair(curr, next);
          if (joined) {
            compoundTokens.push(joined);
            changed = true;
            i++;
            continue;
          }
        }
        const split = vocab.splitCompound(curr);
        if (split) {
          compoundTokens.push(split[0], split[1]);
          changed = true;
          continue;
        }
        compoundTokens.push(curr);
      }
      if (changed && compoundTokens.length > 0) {
        alternateExpandedSets.push(
          compoundTokens.map((tok, idx) => {
            const exp = vocab.expandToken(tok, {
              isLast: idx === compoundTokens.length - 1,
              allowFuzzy: false,
            });
            return { ...exp, weight: vocab.tokenWeight(exp) };
          }),
        );
      }
    }

    return {
      expanded,
      alternateExpandedSets,
      correctedBase: anyCorrection ? correctedWords.join(' ') : null,
    };
  }

  async search(query: string, options: SearchOptions = {}): Promise<CatalogSearchResult> {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Search limit must be a positive integer');
    const signal = options.signal;
    const emptyResult = (): CatalogSearchResult => ({ yours: [], database: [], hasMoreYours: false, hasMoreDatabase: false });
    if (signal?.aborted) return emptyResult();
    const probeLimit = limit + 1;
    const probeOptions: SearchOptions = { ...options, limit: probeLimit };
    const enabledPacks = options.kind === 'meal'
      ? []
      : [...this.packs.values()].filter((pack) => pack.enabled).map((pack) => pack.adapter);
    const failedPackIds: string[] = [];
    const failedSet = new Set<string>();
    const recordFailure = (id: string) => {
      if (!failedSet.has(id)) {
        failedSet.add(id);
        failedPackIds.push(id);
      }
    };

    const calorieQuery = options.exactMeals ? null : parseCalorieQuery(query, options.energyUnit);
    const intentQuery = calorieQuery || options.exactMeals ? null : parseNutrientIntentQuery(query, options.energyUnit);
    const baseTextQuery = intentQuery?.residualQuery || query;
    const quantityQuery = calorieQuery || options.exactMeals || (intentQuery && !intentQuery.residualQuery)
      ? null
      : parseQuantityQuery(baseTextQuery);

    let userResults: SearchCandidate[] = [];
    let packResults: SearchCandidate[] = [];
    let correctedQueryCandidate: string | null = null;
    let globalUnitsForRanking: FoodUnit[] = [];

    if (calorieQuery || (intentQuery && !intentQuery.residualQuery)) {
      const [yoursOut, ...packOutcomes] = await Promise.all([
        this.userLibrary.search(query, probeOptions),
        ...enabledPacks.map(async (source) => {
          try {
            return calorieQuery
              ? await source.search(query, probeOptions)
              : await source.searchNutrientIntentOnly(intentQuery!, probeLimit);
          } catch {
            recordFailure(source.sourceId);
            return [] as SearchCandidate[];
          }
        }),
      ]);
      userResults = yoursOut;
      packResults = packOutcomes.flat();
    } else {
      const effectiveQuery = quantityQuery?.residualQuery || baseTextQuery;
      const classified = classifyQueryTokens(effectiveQuery);
      if (classified.required.length === 0) {
        return { yours: [], database: [], hasMoreYours: false, hasMoreDatabase: false };
      }

      const isShortPrefix = classified.required.length === 1 && classified.required[0]!.length <= 2;
      const allowFuzzy = !options.disableTypoCorrection && !options.exactMeals && !isShortPrefix;
      const vocab = enabledPacks.length > 0 && !isShortPrefix
        ? await this.getMergedVocab(enabledPacks)
        : new MergedVocabIndex([], this.vocabVersion);
      if (signal?.aborted) return emptyResult();

      const { expanded: rawExpanded, alternateExpandedSets, correctedBase } = isShortPrefix
        ? {
            expanded: classified.required.map<ExpandedToken>((token) => ({
              original: token,
              variants: [{ term: token, editDistance: 0, via: 'exact', prefix: true }],
              correction: null,
            })),
            alternateExpandedSets: [] as ExpandedToken[][],
            correctedBase: null,
          }
        : this.buildTokenExpansions(classified.required, vocab, allowFuzzy);

      // Compute exact corpus document frequency across names, brands, aliases, exact/stem variants,
      // and Unicode terms so stemmed plurals ("burritos" -> "burrito") and common alias-only or
      // non-Latin words never receive artificially inflated distinctiveness.
      const corpusN = Math.max(vocab.corpusDocCount, vocab.maxDocCount, 5);
      const applyCorpusWeights = async (tokens: readonly ExpandedToken[]): Promise<ExpandedToken[]> => {
        if (enabledPacks.length === 0 || tokens.length === 0) return [...tokens];
        return Promise.all(
          tokens.map(async (exp) => {
            const dfTerms = exp.correction
              ? [exp.correction]
              : exp.variants.filter((v) => v.via === 'exact' || v.via === 'stem').map((v) => v.term);
            const terms = dfTerms.length > 0 ? dfTerms : [exp.original];
            const counts = await Promise.all(
              enabledPacks.map((pack) => pack.getTermDocCount(terms).catch(() => 0)),
            );
            const df = counts.reduce((sum, c) => sum + c, 0);
            return { ...exp, weight: Math.log((corpusN + 1) / (df + 1)) + 1 };
          }),
        );
      };

      const needsUnitsBeforePackFilter = Boolean(intentQuery && quantityQuery && enabledPacks.length > 0);
      const [expanded, weightedAlternates, historyStatsByKey, allUserUnitsByKey] = await Promise.all([
        isShortPrefix ? Promise.resolve(rawExpanded) : applyCorpusWeights(rawExpanded),
        alternateExpandedSets.length > 0
          ? Promise.all(alternateExpandedSets.map((set) => applyCorpusWeights(set)))
          : Promise.resolve([] as ExpandedToken[][]),
        !calorieQuery && !intentQuery && enabledPacks.length > 0
          ? this.library.listAllLearnedPortionStats().catch(() => new Map<string, { useCount: number; lastUsedAt: string }>())
          : Promise.resolve(new Map<string, { useCount: number; lastUsedAt: string }>()),
        needsUnitsBeforePackFilter
          ? this.library.listAllUserFoodUnits().catch(() => new Map<string, FoodUnit[]>())
          : Promise.resolve(new Map<string, FoodUnit[]>()),
      ]);
      if (signal?.aborted) return emptyResult();

      if (correctedBase) {
        correctedQueryCandidate = formatCorrectedQuery(correctedBase, quantityQuery, intentQuery);
      }

      // Match keys against enabled pack prefixes longest-first so pack IDs containing ':' (e.g. "custom:local") work cleanly.
      const packsLongestFirst = [...enabledPacks].sort((a, b) => b.sourceId.length - a.sourceId.length);
      const splitPackFoodKey = (key: string): { packId: string; foodId: string } | null => {
        for (const pack of packsLongestFirst) {
          const prefix = `${pack.sourceId}:`;
          if (key.startsWith(prefix)) {
            return { packId: pack.sourceId, foodId: key.slice(prefix.length) };
          }
        }
        return null;
      };

      const nowMs = Date.now();
      const historyBoostByPack = new Map<string, Map<string, number>>();
      if (historyStatsByKey.size > 0) {
        for (const [key, stats] of historyStatsByKey) {
          const parsed = splitPackFoodKey(key);
          if (!parsed) continue;
          const boost = historyBoostFor(stats, nowMs);
          if (boost <= 0) continue;
          let packMap = historyBoostByPack.get(parsed.packId);
          if (!packMap) {
            packMap = new Map<string, number>();
            historyBoostByPack.set(parsed.packId, packMap);
          }
          packMap.set(parsed.foodId, boost);
        }
      }

      const personalUnitsByPack = new Map<string, Map<string, FoodUnit[]>>();
      if (needsUnitsBeforePackFilter) {
        globalUnitsForRanking = allUserUnitsByKey.get(GLOBAL_FOOD_UNITS_KEY) ?? [];
        for (const [key, units] of allUserUnitsByKey) {
          if (key === GLOBAL_FOOD_UNITS_KEY || units.length === 0) continue;
          const parsed = splitPackFoodKey(key);
          if (!parsed) continue;
          let packMap = personalUnitsByPack.get(parsed.packId);
          if (!packMap) {
            packMap = new Map<string, FoodUnit[]>();
            personalUnitsByPack.set(parsed.packId, packMap);
          }
          packMap.set(parsed.foodId, units);
        }
      }

      const needle = normalizeSearchText(effectiveQuery);
      const literalNeedle = normalizeSearchText(baseTextQuery);
      const prep = preferredPreparation(effectiveQuery, options.preferredPrepState);
      const ftsClause = isShortPrefix
        ? `({name} : ^${escapeFtsTerm(classified.required[0]!)}* OR {brand} : ^${escapeFtsTerm(classified.required[0]!)}*)`
        : buildFtsMatchClause(expanded, 'AND');

      const alternateQueries = weightedAlternates
        .map((requiredTokens) => ({ ftsClause: buildFtsMatchClause(requiredTokens, 'AND'), requiredTokens }))
        .filter((entry) => entry.ftsClause && entry.ftsClause !== ftsClause);

      const primaryPlan: PackSearchPlan = {
        rawQuery: effectiveQuery,
        needle,
        literalNeedle,
        requiredTokens: expanded,
        softTokens: classified.soft,
        ftsClause,
        ...(alternateQueries.length > 0 ? { alternateQueries } : {}),
        prep,
        vocabVersion: vocab.version,
        isShortPrefix,
        isRelaxedFallback: false,
        minRequiredMatches: expanded.length,
        intent: intentQuery,
        requestedQuantity: quantityQuery?.quantity ?? null,
        ...(globalUnitsForRanking.length > 0 ? { globalUnits: globalUnitsForRanking } : {}),
      };

      const runAcrossPacks = async (plan: PackSearchPlan): Promise<SearchCandidate[]> => {
        const outcomes = await Promise.all(
          enabledPacks.map(async (source) => {
            if (failedSet.has(source.sourceId)) return [] as SearchCandidate[];
            try {
              const packBoosts = historyBoostByPack.get(source.sourceId);
              const packPersonalUnits = personalUnitsByPack.get(source.sourceId);
              const packPlan: PackSearchPlan = {
                ...plan,
                ...(packBoosts ? { historyBoostById: packBoosts } : {}),
                ...(packPersonalUnits ? { personalUnitsById: packPersonalUnits } : {}),
              };
              return await source.searchPrepared(packPlan, probeLimit);
            } catch {
              recordFailure(source.sourceId);
              return [] as SearchCandidate[];
            }
          }),
        );
        return outcomes.flat();
      };

      const [yoursOut, primaryPackResults] = await Promise.all([
        this.userLibrary.search(query, probeOptions),
        enabledPacks.length > 0 ? runAcrossPacks(primaryPlan) : Promise.resolve([] as SearchCandidate[]),
      ]);

      userResults = yoursOut;
      packResults = primaryPackResults;
      if (signal?.aborted) return emptyResult();

      // Bounded, high-precision registry-level fallback (decided across ALL enabled packs):
      // - For 2-3 tokens: try n-1 subsets (at most 3 queries per pack).
      // - For 4+ tokens: run ONE single bounded OR pass per pack and enforce >= 60% token coverage (min 2 tokens).
      if (enabledPacks.length > 0 && packResults.length < 3 && expanded.length >= 2 && !isShortPrefix) {
        const fallbackCandidates: SearchCandidate[] = [...packResults];

        if (expanded.length <= 3) {
          const minMatches = expanded.length === 2 ? 1 : 2;
          const subsetClauses = new Set<string>();
          for (let omit = 0; omit < expanded.length; omit++) {
            const sub = expanded.filter((_, idx) => idx !== omit);
            const clause = buildFtsMatchClause(sub, 'AND');
            if (clause && clause !== ftsClause) subsetClauses.add(clause);
          }
          const subsetBatches = await Promise.all(
            [...subsetClauses].map((clause) =>
              runAcrossPacks({
                ...primaryPlan,
                ftsClause: clause,
                alternateQueries: [],
                isRelaxedFallback: true,
                minRequiredMatches: minMatches,
              }),
            ),
          );
          for (const batch of subsetBatches) fallbackCandidates.push(...batch);
        } else {
          const minMatches = Math.max(2, Math.ceil(expanded.length * 0.6));
          const orClause = buildFtsMatchClause(expanded, 'OR');
          if (orClause && orClause !== ftsClause) {
            const orHits = await runAcrossPacks({
              ...primaryPlan,
              ftsClause: orClause,
              alternateQueries: [],
              isRelaxedFallback: true,
              minRequiredMatches: minMatches,
            });
            fallbackCandidates.push(...orHits);
          }
        }
        packResults = fallbackCandidates;
      }
    }

    if (signal?.aborted) return emptyResult();
    const results = [...userResults, ...packResults];
    const databaseFoods = results.filter((candidate) => candidate.bucket === 'database').map((candidate) => candidate.food);
    const dbKeys = databaseFoods.map((food) => foodKey(food));
    const unitsByKey = await this.library.listUserFoodUnitsForKeys(dbKeys);
    if (signal?.aborted) return emptyResult();

    const merged = results.map((candidate) => {
      if (candidate.bucket === 'yours') return candidate;
      const key = foodKey(candidate.food);
      const personal = unitsByKey.get(key);
      if (!personal?.length) return candidate;
      return {
        ...candidate,
        food: { ...candidate.food, units: mergeFoodUnits(candidate.food.units, personal) },
      };
    });

    const ranked = rankCandidates(merged, query, options.preferredPrepState, {
      ...(options.energyUnit !== undefined ? { energyUnit: options.energyUnit } : {}),
      allowCalorieMatch: !options.exactMeals,
      allowIntentMatch: !options.exactMeals,
      ...(quantityQuery ? { requestedQuantity: quantityQuery.quantity } : {}),
      ...(globalUnitsForRanking.length > 0 ? { globalUnits: globalUnitsForRanking } : {}),
    });

    const dedupeBucket = (items: SearchCandidate[]) => {
      const seen = new Set<string>();
      const unique: SearchCandidate[] = [];
      for (const candidate of items) {
        const key = foodKey(candidate.food);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(candidate);
      }
      return unique;
    };

    const yoursUnique = dedupeBucket(ranked.filter((candidate) => candidate.bucket === 'yours'));
    const databaseUnique = dedupeBucket(ranked.filter((candidate) => candidate.bucket === 'database'));
    const databaseFinal = !calorieQuery && !(intentQuery && !intentQuery.residualQuery)
      ? demoteDuplicateNames(databaseUnique)
      : databaseUnique;

    const topYours = yoursUnique.slice(0, limit);
    const topDb = databaseFinal.slice(0, limit);
    const fuzzyHit = [...topYours, ...topDb].find((c) => (c.editDistance ?? 0) > 0);
    const resolvedCorrection = fuzzyHit
      ? (correctedQueryCandidate ?? (fuzzyHit.bucket === 'yours'
          ? formatCorrectedQuery(fuzzyHit.food.name, quantityQuery, intentQuery)
          : null))
      : null;

    return {
      yours: topYours,
      database: topDb,
      hasMoreYours: yoursUnique.length > limit,
      hasMoreDatabase: databaseFinal.length > limit,
      ...(resolvedCorrection ? { correctedQuery: resolvedCorrection } : {}),
      ...(quantityQuery ? { requestedQuantity: quantityQuery.quantity } : {}),
      ...(failedPackIds.length > 0 ? { failedPackIds } : {}),
    };
  }

  async lookupBarcode(rawCode: string, symbology?: string): Promise<FoodRecord | null> {
    const code = normalizeBarcode(rawCode, symbology);
    const custom = await this.userLibrary.lookupBarcode(code);
    if (custom) return custom;
    const packs = [...this.packs.values()]
      .filter((pack) => pack.enabled)
      .sort((a, b) => a.adapter.priority - b.adapter.priority || a.adapter.sourceId.localeCompare(b.adapter.sourceId));
    for (const pack of packs) {
      try {
        const food = await pack.adapter.lookupBarcode(code);
        if (food) return this.personalUnits(food);
      } catch {
        /* Isolate individual pack query failures so remaining sources still work. */
      }
    }
    return null;
  }

  /** Resolve the resting Library in display order with one batched lookup per pack.
   * Prefer live records, retaining frozen pins/history when a source disappears. */
  async resolveLibraryFoods(
    custom: readonly FoodRecord[], meals: readonly MealTemplate[],
    pinned: readonly FoodRecord[], recent: readonly FoodRecord[],
  ): Promise<FoodRecord[]> {
    const local = new Map(custom.map(food => [food.id, food]));
    for (const meal of meals) {
      try { local.set('meal:' + meal.id, this.userLibrary.loggable(meal)); }
      catch { /* Keep other valid foods available if a recipe cannot be converted. */ }
    }
    const ordered = new Map<string, FoodRecord>();
    const byPack = new Map<string, string[]>();
    const add = (food: FoodRecord) => {
      const key = foodKey(food);
      if (ordered.has(key)) return;
      ordered.set(key, food);
      if (food.source_pack_id) {
        const ids = byPack.get(food.source_pack_id) ?? [];
        ids.push(food.id);
        byPack.set(food.source_pack_id, ids);
      }
    };
    pinned.forEach(add);
    for (const meal of meals) {
      const food = local.get('meal:' + meal.id);
      if (food) add(food);
    }
    custom.forEach(add);
    recent.forEach(add);
    const live = new Map<string, FoodRecord>();
    const [personal] = await Promise.all([
      this.library.listUserFoodUnitsForKeys([...ordered.keys()]),
      ...[...byPack].map(async ([id, ids]) => {
        const pack = this.packs.get(id);
        if (!pack?.enabled) return;
        for (const food of await pack.adapter.getByIds(ids).catch(() => [])) live.set(foodKey(food), food);
      }),
    ]);
    return [...ordered].map(([key, fallback]) => {
      const food = fallback.source_pack_id ? live.get(key) : local.get(fallback.id);
      return this.userLibrary.mergePersonalUnits(food ?? fallback, personal.get(key) ?? []);
    });
  }

  async getById(packId: string | null, foodId: string): Promise<FoodRecord | null> {
    if (packId === null || packId === this.userLibrary.sourceId) return this.userLibrary.getById(foodId);
    const pack = this.packs.get(packId);
    if (!pack?.enabled) return null;
    try {
      const food = await pack.adapter.getById(foodId);
      return food ? this.personalUnits(food) : null;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    for (const id of [...this.packs.keys()]) await this.unmountPack(id);
  }
}
