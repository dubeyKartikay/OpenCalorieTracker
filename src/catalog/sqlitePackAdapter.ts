import { foodRecordSchema, GRAMS_PER_OUNCE, normalizeBarcode, nutrientKeys, packMetaSchema } from '../domain';
import type { FoodRecord, FoodUnit, NormalizedBarcode, PackMeta, PrepState, Quantity } from '../domain';
import type { SqlDatabase } from '../storage/driver';
import { calorieMatchTier, defaultServingKcal, parseCalorieQuery } from './calorieQuery';
import {
  classifyQueryTokens,
  MergedVocabIndex,
  normalizeSearchText,
  queryTokens,
  type ExpandedToken,
  type VocabEntry,
} from './fuzzyVocab';
import { effectiveServingKcal, matchesNutrientIntent, parseNutrientIntentQuery, type NutrientIntentQuery } from './intentQuery';
import { parseQuantityQuery } from './quantityQuery';
import { appendFallbackFoodUnits, evaluateFoodMatch, mergeFoodUnits, preferredPreparation } from './ranker';
import type { FoodSourceAdapter, SearchCandidate, SearchMatchClass, SearchMatchedVia, SearchOptions } from './types';

export const SUPPORTED_PACK_SCHEMA_VERSION = 2;

export async function validatePackDatabase(db: SqlDatabase): Promise<PackMeta> {
  const required = ['pack_meta', 'foods', 'food_aliases', 'food_units', 'food_barcodes', 'foods_vocab', 'foods_fts'];
  const tables = await db.getAllAsync<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
  for (const name of required) {
    if (!tables.some((table) => table.name === name)) throw new Error(`Invalid pack: missing table ${name}`);
  }
  const metas = await db.getAllAsync<PackMeta>(
    'SELECT pack_id,name,version,kind,region,license,attribution_text,attribution_url,schema_version FROM pack_meta',
  );
  if (metas.length !== 1) throw new Error('Invalid pack: expected one metadata row');
  const meta = packMetaSchema.parse(metas[0]);
  if (meta.schema_version !== SUPPORTED_PACK_SCHEMA_VERSION) {
    throw new Error(`Unsupported pack schema version: ${meta.schema_version}`);
  }
  const fts = await db.getFirstAsync<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='foods_fts'");
  if (!fts || !/USING\s+fts5\s*\(/i.test(fts.sql)) throw new Error('Invalid pack: foods_fts must use FTS5');
  await db.getAllAsync(
    'SELECT food_id, rank FROM foods_fts WHERE foods_fts MATCH ? ORDER BY rank LIMIT 1',
    '"octpackvalidationprobe"*',
  );
  await db.getAllAsync(
    `SELECT id,name,brand,category,prep_state,basis,serving_g,serving_ml,serving_kcal,search_priority,name_norm,brand_name_norm,${nutrientKeys.join(',')} FROM foods ORDER BY id LIMIT 0`,
  );
  await db.getAllAsync('SELECT id,food_id,alias,lang,alias_norm FROM food_aliases ORDER BY id LIMIT 0');
  await db.getAllAsync('SELECT id,food_id,label,grams,ml FROM food_units ORDER BY id LIMIT 0');
  await db.getAllAsync('SELECT id,food_id,raw_code,symbology,gtin14 FROM food_barcodes ORDER BY id LIMIT 0');
  await db.getAllAsync('SELECT term,doc_count,phonetic FROM foods_vocab LIMIT 0');
  return meta;
}

function escapeFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/** Tokenize user text, quote every token, and build a safe conjunctive FTS5 query. */
export function sanitizeFtsQuery(query: string): string {
  const tokens = [...new Set(queryTokens(query))];
  return tokens
    .map((token, idx) => `${escapeFtsTerm(token)}${idx === tokens.length - 1 && token.length >= 2 ? '*' : ''}`)
    .join(' AND ');
}

export function buildFtsMatchClause(expandedTokens: readonly ExpandedToken[], joiner: 'AND' | 'OR' = 'AND'): string {
  const groups: string[] = [];
  for (const token of expandedTokens) {
    const parts = token.variants
      .filter((v) => v.term.length > 0)
      .map((v) => `${escapeFtsTerm(v.term)}${v.prefix ? '*' : ''}`);
    if (parts.length === 0) continue;
    groups.push(parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`);
  }
  return groups.join(` ${joiner} `);
}

export interface PackSearchPlan {
  rawQuery: string;
  needle: string;
  /** Original normalized query before stripping an explicit serving quantity (preserves literal food names like "250 ml Coke"). */
  literalNeedle?: string | undefined;
  requiredTokens: readonly ExpandedToken[];
  softTokens: readonly string[];
  ftsClause: string;
  /** Optional compound split/join alternatives merged alongside `ftsClause` without replacing literal tokens. */
  alternateQueries?: readonly { ftsClause: string; requiredTokens: readonly ExpandedToken[] }[];
  prep: PrepState | undefined;
  vocabVersion: number;
  isShortPrefix: boolean;
  isRelaxedFallback: boolean;
  minRequiredMatches: number;
  intent: NutrientIntentQuery | null;
  requestedQuantity?: Quantity | null | undefined;
  /** Optional per-food history boost map applied before per-pack truncation so Show More never jumps a logged food to #1. */
  historyBoostById?: ReadonlyMap<string, number> | undefined;
  /** Optional personal units per food ID (pack-local) for requested-serving calorie filtering/sorting before truncation. */
  personalUnitsById?: ReadonlyMap<string, readonly FoodUnit[]> | undefined;
  /** Optional global fallback units (`library:all-foods`) for requested-serving calorie filtering/sorting before truncation. */
  globalUnits?: readonly FoodUnit[] | undefined;
}

interface ScoredFtsHit {
  id: string;
  nameNorm: string;
  brandNorm: string;
  bm25Rank: number;
  matchClass: SearchMatchClass;
  tier: SearchCandidate['matchTier'];
  editDistance: number;
  matchedVia: SearchMatchedVia;
  relevanceScore: number;
  withinPackScore: number;
  matchedAlias: string | null;
  prepStateMatch: boolean;
  isDuplicateName: boolean;
  hasSameNamePeer: boolean;
  /** Nutrient tie-break fields when `plan.intent` is active so per-source ordering matches registry merge order. */
  proteinG: number;
  carbsG: number;
  sugarG: number | null;
  fiberG: number | null;
  servingKcal: number;
}

const FTS_RANK_CACHE_MAX = 24;
const TERM_DOC_COUNT_CACHE_MAX = 512;
const SQL_IN_BATCH_SIZE = 200;
const BASE_CANDIDATE_WINDOW = 600;
const MAX_CANDIDATE_WINDOW = 2400;

function computeCandidateWindow(limit: number): number {
  const target = Math.max(BASE_CANDIDATE_WINDOW, limit);
  return Math.ceil(target / BASE_CANDIDATE_WINDOW) * BASE_CANDIDATE_WINDOW;
}

function buildIntentSqlFilter(
  intent: NutrientIntentQuery,
  aliasPrefix = '',
  options?: { skipServingKcal?: boolean },
): { clause: string; params: number[] } {
  const col = (name: string) => (aliasPrefix ? `${aliasPrefix}.${name}` : name);
  const where: string[] = [];
  const params: number[] = [];
  if (intent.minProteinG !== undefined) { where.push(`${col('protein_g')} >= ?`); params.push(intent.minProteinG); }
  if (intent.maxCarbsG !== undefined) { where.push(`${col('carbs_g')} <= ?`); params.push(intent.maxCarbsG); }
  if (intent.maxSugarG !== undefined) { where.push(`${col('sugar_g')} IS NOT NULL AND ${col('sugar_g')} <= ?`); params.push(intent.maxSugarG); }
  if (intent.minFiberG !== undefined) { where.push(`${col('fiber_g')} IS NOT NULL AND ${col('fiber_g')} >= ?`); params.push(intent.minFiberG); }
  if (intent.maxServingKcal !== undefined && !options?.skipServingKcal) {
    where.push(`${col('serving_kcal')} ${intent.maxServingKcalExclusive ? '<' : '<='} ?`);
    params.push(intent.maxServingKcal);
  }
  return { clause: where.join(' AND '), params };
}

function computeMinimalRowServingKcal(
  row: { basis: string | null; serving_g: number | null; serving_ml: number | null; kcal: number; serving_kcal: number },
  requestedQuantity: Quantity | null | undefined,
): number {
  if (!requestedQuantity || !Number.isFinite(requestedQuantity.amount) || requestedQuantity.amount <= 0) {
    return row.serving_kcal;
  }
  const { amount, unit } = requestedQuantity;
  if (unit === 'g' || unit === 'oz') {
    const grams = unit === 'oz' ? amount * GRAMS_PER_OUNCE : amount;
    if (row.basis === 'per_100g') return (row.kcal * grams) / 100;
    if (row.basis === 'per_serving' && row.serving_g !== null && row.serving_g > 0) {
      return (row.kcal * grams) / row.serving_g;
    }
  } else if (unit === 'ml') {
    if (row.basis === 'per_100ml') return (row.kcal * amount) / 100;
    if (row.basis === 'per_serving' && row.serving_ml !== null && row.serving_ml > 0) {
      return (row.kcal * amount) / row.serving_ml;
    }
  } else if (unit === 'serving') {
    return row.serving_kcal * amount;
  }
  return row.serving_kcal;
}

function collectNeedleRotations(needle: string): string[] {
  const words = needle ? needle.split(' ').filter(Boolean) : [];
  if (words.length < 2 || words.length > 16) return [];
  const rotations: string[] = [];
  for (let split = 1; split < words.length; split++) {
    rotations.push([...words.slice(split), ...words.slice(0, split)].join(' '));
  }
  return rotations;
}

function sortAndDemoteScoredHits(
  hits: readonly ScoredFtsHit[],
  intent: NutrientIntentQuery | null,
): ScoredFtsHit[] {
  const sorted = [...hits].sort(
    (a, b) =>
      a.matchClass - b.matchClass ||
      Number(b.prepStateMatch) - Number(a.prepStateMatch) ||
      (intent ? compareScoredByIntent(a, b, intent.sortBy) : 0) ||
      b.relevanceScore - a.relevanceScore ||
      b.withinPackScore - a.withinPackScore ||
      a.bm25Rank - b.bm25Rank ||
      a.id.localeCompare(b.id),
  );

  // Demote same-name duplicates within the pack BEFORE truncating to `limit`,
  // so distinct dishes aren't crowded out of page 1 and Show More never reorders earlier hits.
  const firstByKey = new Map<string, number>();
  const primary: ScoredFtsHit[] = [];
  const demoted: ScoredFtsHit[] = [];
  for (const rawHit of sorted) {
    const hit: ScoredFtsHit = { ...rawHit, isDuplicateName: false, hasSameNamePeer: false };
    const key = `${hit.nameNorm}\0${hit.brandNorm}`;
    const existingIdx = hit.nameNorm ? firstByKey.get(key) : undefined;
    if (existingIdx !== undefined) {
      const first = primary[existingIdx]!;
      if (first.editDistance === 0 && hit.editDistance === 0 && first.tier === hit.tier) {
        first.hasSameNamePeer = true;
      }
      demoted.push({ ...hit, isDuplicateName: true });
    } else {
      if (hit.nameNorm) firstByKey.set(key, primary.length);
      primary.push(hit);
    }
  }
  return demoted.length > 0 ? [...primary, ...demoted] : primary;
}

function compareScoredByIntent(a: ScoredFtsHit, b: ScoredFtsHit, sortBy: NutrientIntentQuery['sortBy']): number {
  const kcalDiff = () => Math.round(a.servingKcal * 1e6) - Math.round(b.servingKcal * 1e6);
  switch (sortBy) {
    case 'protein_desc':
      return b.proteinG - a.proteinG || kcalDiff();
    case 'carbs_asc':
      return a.carbsG - b.carbsG || b.proteinG - a.proteinG;
    case 'serving_kcal_asc':
      return kcalDiff() || b.proteinG - a.proteinG;
    case 'fiber_desc':
      return (b.fiberG ?? -1) - (a.fiberG ?? -1) || kcalDiff();
    case 'sugar_asc':
      return (a.sugarG ?? Number.POSITIVE_INFINITY) - (b.sugarG ?? Number.POSITIVE_INFINITY) || kcalDiff();
  }
}

export class SqlitePackAdapter implements FoodSourceAdapter {
  readonly bucket = 'database' as const;
  readonly sourceId: string;
  private readonly ftsRankCache = new Map<string, { hits: ScoredFtsHit[]; rawHitCount: number }>();
  private readonly termDocCountCache = new Map<string, number>();
  private hasAliasesCache: boolean | null = null;
  private foodCountCache: number | null = null;
  private vocabCache: VocabEntry[] | null = null;
  private vocabFreqMap: Map<string, number> | null = null;
  private localVocabIndex: MergedVocabIndex | null = null;

  constructor(private readonly db: SqlDatabase, private readonly meta: PackMeta, public priority = 100) {
    this.sourceId = meta.pack_id;
  }

  static async create(db: SqlDatabase, priority = 100): Promise<SqlitePackAdapter> {
    return new SqlitePackAdapter(db, await validatePackDatabase(db), priority);
  }

  async getMeta(): Promise<PackMeta> {
    return { ...this.meta };
  }

  /** Reads the prebuilt compact `foods_vocab` table (100% query_only safe, cached in memory). */
  async loadVocab(): Promise<VocabEntry[]> {
    if (this.vocabCache !== null) return this.vocabCache;
    const rows = await this.db.getAllAsync<{ term: unknown; doc_count: unknown; phonetic: unknown }>(
      'SELECT term, doc_count, phonetic FROM foods_vocab',
    );
    const entries: VocabEntry[] = [];
    for (const row of rows) {
      if (typeof row.term !== 'string' || typeof row.doc_count !== 'number') continue;
      entries.push({
        term: row.term,
        docCount: row.doc_count,
        phonetic: typeof row.phonetic === 'string' ? row.phonetic : '',
      });
    }
    this.vocabCache = entries;
    this.vocabFreqMap = new Map(entries.map((entry) => [entry.term, entry.docCount]));
    return entries;
  }

  private cacheTermDocCount(term: string, count: number): void {
    if (this.termDocCountCache.has(term)) {
      this.termDocCountCache.delete(term);
    } else if (this.termDocCountCache.size >= TERM_DOC_COUNT_CACHE_MAX) {
      const oldestKey = this.termDocCountCache.keys().next().value;
      if (oldestKey !== undefined) this.termDocCountCache.delete(oldestKey);
    }
    this.termDocCountCache.set(term, count);
  }

  /**
   * Returns exact per-food document frequency for one or more exact/stem variant terms
   * across names, brands, and aliases (including non-Latin scripts where SQLite FTS5
   * `remove_diacritics 2` would otherwise conflate distinct Indic vowel signs like दाल vs दिल).
   */
  async getTermDocCount(termOrTerms: string | readonly string[]): Promise<number> {
    const rawTerms = typeof termOrTerms === 'string' ? [termOrTerms] : [...termOrTerms];
    const terms = [...new Set(rawTerms.filter(Boolean))];
    if (terms.length === 0) return 0;
    const cacheKey = terms.join('\0');
    const cached = this.termDocCountCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const allAsciiLatin = terms.every((t) => /^[a-z]+$/.test(t));
    const hasAliases = await this.packHasAliases();

    if (allAsciiLatin && !hasAliases) {
      if (!this.vocabFreqMap) await this.loadVocab();
      const maxCount = terms.reduce((best, t) => Math.max(best, this.vocabFreqMap?.get(t) ?? 0), 0);
      this.cacheTermDocCount(cacheKey, maxCount);
      return maxCount;
    }

    const matchClause = terms.map(escapeFtsTerm).join(' OR ');

    // For non-Latin scripts (e.g. Devanagari), verify exact normalized word match in JS
    // so FTS5 `remove_diacritics 2` cannot conflate distinct vowel-sign words (दाल vs दिल).
    if (!allAsciiLatin) {
      try {
        const rows = await this.db.getAllAsync<{ id: unknown; name: unknown; brand: unknown }>(
          `SELECT DISTINCT f.id, f.name, f.brand
           FROM foods_fts s
           JOIN foods f ON f.id = s.food_id
           WHERE foods_fts MATCH ?
           LIMIT 500`,
          matchClause,
        );
        const ids = rows.filter((r) => typeof r.id === 'string').map((r) => String(r.id));
        const aliasesById = hasAliases && ids.length > 0 ? await this.fetchAliasesByIds(ids) : new Map<string, string[]>();
        const targetSet = new Set(terms.map((t) => normalizeSearchText(t)).filter(Boolean));
        let count = 0;
        for (const row of rows) {
          if (typeof row.id !== 'string') continue;
          const parts: string[] = [];
          if (typeof row.name === 'string') parts.push(row.name);
          if (typeof row.brand === 'string') parts.push(row.brand);
          const aliases = aliasesById.get(row.id);
          if (aliases) parts.push(...aliases);
          const words = normalizeSearchText(parts.join(' ')).split(' ');
          if (words.some((w) => targetSet.has(w))) count++;
        }
        this.cacheTermDocCount(cacheKey, count);
        return count;
      } catch {
        return 0;
      }
    }

    try {
      const row = await this.db.getFirstAsync<{ count: unknown }>(
        'SELECT COUNT(*) AS count FROM foods_fts WHERE foods_fts MATCH ?',
        matchClause,
      );
      const count = typeof row?.count === 'number' && Number.isFinite(row.count) && row.count >= 0 ? row.count : 0;
      this.cacheTermDocCount(cacheKey, count);
      return count;
    } catch {
      return 0;
    }
  }

  /** Returns the total number of foods in this pack, preferring v2 `pack_meta.food_count` to avoid scanning `foods`. */
  async getFoodCount(): Promise<number> {
    if (this.foodCountCache !== null) return this.foodCountCache;
    try {
      const metaRow = await this.db.getFirstAsync<{ food_count: unknown }>('SELECT food_count FROM pack_meta LIMIT 1');
      if (typeof metaRow?.food_count === 'number' && Number.isFinite(metaRow.food_count) && metaRow.food_count >= 0) {
        this.foodCountCache = metaRow.food_count;
        return metaRow.food_count;
      }
    } catch {
      /* Older or custom pack_meta without food_count falls back to COUNT(*). */
    }
    const row = await this.db.getFirstAsync<{ count: unknown }>('SELECT COUNT(*) AS count FROM foods');
    const count = typeof row?.count === 'number' && Number.isFinite(row.count) && row.count >= 0 ? row.count : 0;
    this.foodCountCache = count;
    return count;
  }

  private async getLocalVocabIndex(): Promise<MergedVocabIndex> {
    if (this.localVocabIndex) return this.localVocabIndex;
    const entries = await this.loadVocab();
    const foodCount = await this.getFoodCount().catch(() => 0);
    this.localVocabIndex = new MergedVocabIndex(entries, 1, foodCount);
    return this.localVocabIndex;
  }

  /** Pure in-memory schema validation, separated from SQL reads so I/O failures propagate cleanly. */
  private parseFoodRow(row: Record<string, unknown>, units: FoodUnit[]): FoodRecord {
    return foodRecordSchema.parse({
      id: row.id, name: row.name, brand: row.brand, category: row.category,
      prep_state: row.prep_state, basis: row.basis, serving_g: row.serving_g, serving_ml: row.serving_ml,
      nutrients: Object.fromEntries(nutrientKeys.map((key) => [key, row[key]])), units,
      provenance_kind: 'database', source_pack_id: this.meta.pack_id, source_id: row.id, source_version: this.meta.version,
    });
  }

  private async hydrate(row: Record<string, unknown>): Promise<FoodRecord> {
    const units = await this.db.getAllAsync<FoodUnit>('SELECT label,grams,ml FROM food_units WHERE food_id=? ORDER BY id', String(row.id));
    return this.parseFoodRow(row, units);
  }

  private async fetchRowsAndUnitsByIds(ids: readonly string[]): Promise<{
    rowsById: Map<string, Record<string, unknown>>;
    unitsById: Map<string, FoodUnit[]>;
  }> {
    const rowsById = new Map<string, Record<string, unknown>>();
    const unitsById = new Map<string, FoodUnit[]>();
    for (let start = 0; start < ids.length; start += SQL_IN_BATCH_SIZE) {
      const slice = ids.slice(start, start + SQL_IN_BATCH_SIZE);
      const placeholders = slice.map(() => '?').join(',');
      const [foodRows, unitRows] = await Promise.all([
        this.db.getAllAsync<Record<string, unknown>>(
          `SELECT * FROM foods WHERE id IN (${placeholders})`,
          ...slice,
        ),
        this.db.getAllAsync<FoodUnit & { food_id: string }>(
          `SELECT food_id, label, grams, ml FROM food_units WHERE food_id IN (${placeholders}) ORDER BY food_id, id`,
          ...slice,
        ),
      ]);
      for (const row of foodRows) {
        if (typeof row.id === 'string') rowsById.set(row.id, row);
      }
      for (const row of unitRows) {
        if (typeof row.food_id !== 'string') continue;
        const unit: FoodUnit = { label: row.label, grams: row.grams, ml: row.ml };
        const list = unitsById.get(row.food_id);
        if (list) list.push(unit);
        else unitsById.set(row.food_id, [unit]);
      }
    }
    return { rowsById, unitsById };
  }

  private async fetchUnitsByIds(ids: readonly string[]): Promise<Map<string, FoodUnit[]>> {
    const unitsById = new Map<string, FoodUnit[]>();
    for (let start = 0; start < ids.length; start += SQL_IN_BATCH_SIZE) {
      const slice = ids.slice(start, start + SQL_IN_BATCH_SIZE);
      const placeholders = slice.map(() => '?').join(',');
      const unitRows = await this.db.getAllAsync<FoodUnit & { food_id: string }>(
        `SELECT food_id, label, grams, ml FROM food_units WHERE food_id IN (${placeholders}) ORDER BY food_id, id`,
        ...slice,
      );
      for (const unitRow of unitRows) {
        if (typeof unitRow.food_id !== 'string') continue;
        const unit: FoodUnit = { label: unitRow.label, grams: unitRow.grams, ml: unitRow.ml };
        const list = unitsById.get(unitRow.food_id);
        if (list) list.push(unit);
        else unitsById.set(unitRow.food_id, [unit]);
      }
    }
    return unitsById;
  }

  private async fetchAliasesByIds(ids: readonly string[]): Promise<Map<string, string[]>> {
    const aliasesByFoodId = new Map<string, string[]>();
    if (ids.length === 0 || !(await this.packHasAliases())) return aliasesByFoodId;
    for (let start = 0; start < ids.length; start += SQL_IN_BATCH_SIZE) {
      const slice = ids.slice(start, start + SQL_IN_BATCH_SIZE);
      const placeholders = slice.map(() => '?').join(',');
      const aliasRows = await this.db.getAllAsync<{ food_id: unknown; alias: unknown }>(
        `SELECT food_id, alias FROM food_aliases WHERE food_id IN (${placeholders}) ORDER BY food_id, id`,
        ...slice,
      );
      for (const row of aliasRows) {
        if (typeof row.food_id !== 'string' || typeof row.alias !== 'string') continue;
        const list = aliasesByFoodId.get(row.food_id);
        if (list) list.push(row.alias);
        else aliasesByFoodId.set(row.food_id, [row.alias]);
      }
    }
    return aliasesByFoodId;
  }

  private async packHasAliases(): Promise<boolean> {
    if (this.hasAliasesCache !== null) return this.hasAliasesCache;
    const row = await this.db.getFirstAsync<{ found: number }>('SELECT 1 AS found FROM food_aliases LIMIT 1');
    this.hasAliasesCache = row !== null;
    return this.hasAliasesCache;
  }

  private cacheScoredHits(cacheKey: string, value: { hits: ScoredFtsHit[]; rawHitCount: number }): void {
    if (this.ftsRankCache.has(cacheKey)) {
      this.ftsRankCache.delete(cacheKey);
    } else if (this.ftsRankCache.size >= FTS_RANK_CACHE_MAX) {
      const oldestKey = this.ftsRankCache.keys().next().value;
      if (oldestKey !== undefined) this.ftsRankCache.delete(oldestKey);
    }
    this.ftsRankCache.set(cacheKey, value);
  }

  private async loadScoredHits(plan: PackSearchPlan, windowSize: number): Promise<{ hits: ScoredFtsHit[]; rawHitCount: number }> {
    const intentKey = plan.intent
      ? `${plan.intent.sortBy}:${plan.intent.minProteinG ?? ''}:${plan.intent.maxCarbsG ?? ''}:${plan.intent.maxSugarG ?? ''}:${plan.intent.minFiberG ?? ''}:${plan.intent.maxServingKcal ?? ''}:${plan.intent.maxServingKcalExclusive ? '1' : '0'}`
      : '';
    const qtyKey = plan.requestedQuantity ? `${plan.requestedQuantity.amount}:${plan.requestedQuantity.unit}` : '';
    const weightKey = plan.requiredTokens.map((t) => `${t.original}:${Math.round((t.weight ?? 1) * 1000)}`).join(',');
    const altKey = plan.alternateQueries?.map((a) => a.ftsClause).join('\u0001') ?? '';
    const cacheKey = `${plan.ftsClause}\0${altKey}\0${plan.needle}\0${plan.literalNeedle ?? ''}\0${plan.prep ?? ''}\0${plan.isRelaxedFallback ? '1' : '0'}\0${plan.minRequiredMatches}\0${plan.vocabVersion}\0${weightKey}\0${intentKey}\0${qtyKey}\0${windowSize}`;
    const cached = this.ftsRankCache.get(cacheKey);
    if (cached) {
      this.ftsRankCache.delete(cacheKey);
      this.ftsRankCache.set(cacheKey, cached);
      return cached;
    }

    interface MinimalFoodRow {
      id: unknown;
      name: unknown;
      brand: unknown;
      category: unknown;
      prep_state: unknown;
      basis: unknown;
      serving_g: unknown;
      serving_ml: unknown;
      kcal: unknown;
      search_priority: unknown;
      protein_g: unknown;
      carbs_g: unknown;
      sugar_g: unknown;
      fiber_g: unknown;
      serving_kcal: unknown;
    }

    const skipSqlServingKcal = Boolean(plan.requestedQuantity);
    const intentSql = plan.intent
      ? buildIntentSqlFilter(plan.intent, 'f', { skipServingKcal: skipSqlServingKcal })
      : { clause: '', params: [] as number[] };
    const intentAndClause = intentSql.clause ? ` AND ${intentSql.clause}` : '';

    // Step 1: Bounded FTS5 retrieval. When nutrient intent is active, apply nutrient SQL predicates
    // BEFORE LIMIT so high-ranking non-matching rows never hide valid nutrient-matching rows.
    const runFtsQuery = (clause: string): Promise<MinimalFoodRow[]> => {
      if (plan.intent) {
        let intentOrder = 'f.search_priority DESC';
        switch (plan.intent.sortBy) {
          case 'protein_desc': intentOrder = 'f.protein_g DESC, f.serving_kcal ASC'; break;
          case 'carbs_asc': intentOrder = 'f.carbs_g ASC, f.protein_g DESC'; break;
          case 'serving_kcal_asc': intentOrder = 'f.serving_kcal ASC, f.protein_g DESC'; break;
          case 'fiber_desc': intentOrder = 'COALESCE(f.fiber_g, -1) DESC, f.serving_kcal ASC'; break;
          case 'sugar_asc': intentOrder = 'COALESCE(f.sugar_g, 1e9) ASC, f.serving_kcal ASC'; break;
        }
        return this.db.getAllAsync<MinimalFoodRow>(
          `SELECT DISTINCT f.id, f.name, f.brand, f.category, f.prep_state, f.basis, f.serving_g, f.serving_ml, f.kcal, f.search_priority,
                  f.protein_g, f.carbs_g, f.sugar_g, f.fiber_g, f.serving_kcal
           FROM foods_fts s
           JOIN foods f ON f.id = s.food_id
           WHERE foods_fts MATCH ?${intentAndClause}
           ORDER BY s.rank, ${intentOrder}, f.id
           LIMIT ?`,
          clause,
          ...intentSql.params,
          windowSize,
        );
      }
      if (plan.isShortPrefix) {
        return this.db.getAllAsync<MinimalFoodRow>(
          `WITH hits AS (
             SELECT food_id
             FROM foods_fts
             WHERE foods_fts MATCH ?
             LIMIT ?
           )
           SELECT f.id, f.name, f.brand, f.category, f.prep_state, f.basis, f.serving_g, f.serving_ml, f.kcal, f.search_priority,
                  f.protein_g, f.carbs_g, f.sugar_g, f.fiber_g, f.serving_kcal
           FROM hits h
           JOIN foods f ON f.id = h.food_id`,
          clause,
          windowSize,
        );
      }
      return this.db.getAllAsync<MinimalFoodRow>(
        `WITH hits AS (
           SELECT food_id, rank AS within_score
           FROM foods_fts
           WHERE foods_fts MATCH ?
           ORDER BY rank
           LIMIT ?
         )
         SELECT f.id, f.name, f.brand, f.category, f.prep_state, f.basis, f.serving_g, f.serving_ml, f.kcal, f.search_priority,
                f.protein_g, f.carbs_g, f.sugar_g, f.fiber_g, f.serving_kcal
         FROM hits h
         JOIN foods f ON f.id = h.food_id
         ORDER BY h.within_score, f.id`,
        clause,
        windowSize,
      );
    };

    const mainPromise = runFtsQuery(plan.ftsClause);
    const altPromises = (plan.alternateQueries ?? []).map((alt) => runFtsQuery(alt.ftsClause));

    // Exact-match pinning via indexed normalized keys (independent of FTS window;
    // handles multiword brand+name / name+brand rotations AND reserves an independent
    // pin budget for literal quantity-named foods like "250 ml Coke" so generic rows never crowd them out).
    const shouldPinExact = !plan.isRelaxedFallback && plan.needle.length > 0;
    const hasDistinctLiteral = Boolean(shouldPinExact && plan.literalNeedle && plan.literalNeedle !== plan.needle);
    const hasAliases = shouldPinExact ? await this.packHasAliases() : false;

    const strippedBrandKeys = shouldPinExact
      ? [...new Set([plan.needle, ...collectNeedleRotations(plan.needle)])]
      : [];
    const strippedBrandPlaceholders = strippedBrandKeys.map(() => '?').join(',');
    const exactFoodPinPromise = shouldPinExact
      ? this.db.getAllAsync<MinimalFoodRow>(
          `SELECT id, name, brand, category, prep_state, basis, serving_g, serving_ml, kcal, search_priority,
                  protein_g, carbs_g, sugar_g, fiber_g, serving_kcal
           FROM foods f
           WHERE (f.name_norm = ? OR f.brand_name_norm IN (${strippedBrandPlaceholders}))${intentAndClause}
           ORDER BY f.search_priority DESC, f.id
           LIMIT 64`,
          plan.needle,
          ...strippedBrandKeys,
          ...intentSql.params,
        )
      : Promise.resolve([] as MinimalFoodRow[]);

    const exactAliasPinPromise = shouldPinExact && hasAliases
      ? this.db.getAllAsync<MinimalFoodRow>(
          `SELECT DISTINCT f.id, f.name, f.brand, f.category, f.prep_state, f.basis, f.serving_g, f.serving_ml, f.kcal, f.search_priority,
                  f.protein_g, f.carbs_g, f.sugar_g, f.fiber_g, f.serving_kcal
           FROM food_aliases a
           JOIN foods f ON f.id = a.food_id
           WHERE a.alias_norm = ?${intentAndClause}
           ORDER BY f.search_priority DESC, f.id
           LIMIT 64`,
          plan.needle,
          ...intentSql.params,
        )
      : Promise.resolve([] as MinimalFoodRow[]);

    const literalBrandKeys = hasDistinctLiteral
      ? [...new Set([plan.literalNeedle!, ...collectNeedleRotations(plan.literalNeedle!)])]
      : [];
    const literalBrandPlaceholders = literalBrandKeys.map(() => '?').join(',');
    const exactLiteralFoodPinPromise = hasDistinctLiteral
      ? this.db.getAllAsync<MinimalFoodRow>(
          `SELECT id, name, brand, category, prep_state, basis, serving_g, serving_ml, kcal, search_priority,
                  protein_g, carbs_g, sugar_g, fiber_g, serving_kcal
           FROM foods f
           WHERE (f.name_norm = ? OR f.brand_name_norm IN (${literalBrandPlaceholders}))${intentAndClause}
           ORDER BY f.search_priority DESC, f.id
           LIMIT 32`,
          plan.literalNeedle!,
          ...literalBrandKeys,
          ...intentSql.params,
        )
      : Promise.resolve([] as MinimalFoodRow[]);

    const exactLiteralAliasPinPromise = hasDistinctLiteral && hasAliases
      ? this.db.getAllAsync<MinimalFoodRow>(
          `SELECT DISTINCT f.id, f.name, f.brand, f.category, f.prep_state, f.basis, f.serving_g, f.serving_ml, f.kcal, f.search_priority,
                  f.protein_g, f.carbs_g, f.sugar_g, f.fiber_g, f.serving_kcal
           FROM food_aliases a
           JOIN foods f ON f.id = a.food_id
           WHERE a.alias_norm = ?${intentAndClause}
           ORDER BY f.search_priority DESC, f.id
           LIMIT 32`,
          plan.literalNeedle!,
          ...intentSql.params,
        )
      : Promise.resolve([] as MinimalFoodRow[]);

    const [rawMatchedRows, exactFoodPins, exactAliasPins, exactLiteralFoodPins, exactLiteralAliasPins, ...altRowBatches] = await Promise.all([
      mainPromise,
      exactFoodPinPromise,
      exactAliasPinPromise,
      exactLiteralFoodPinPromise,
      exactLiteralAliasPinPromise,
      ...altPromises,
    ]);

    const seenFoodIds = new Set<string>();
    const matchedRows: {
      id: string;
      name: string;
      brand: string | null;
      category: string | null;
      prep_state: string | null;
      basis: string | null;
      serving_g: number | null;
      serving_ml: number | null;
      kcal: number;
      search_priority: number;
      protein_g: number;
      carbs_g: number;
      sugar_g: number | null;
      fiber_g: number | null;
      serving_kcal: number;
    }[] = [];

    const pushRow = (row: MinimalFoodRow) => {
      if (typeof row.id !== 'string' || seenFoodIds.has(row.id)) return;
      seenFoodIds.add(row.id);
      matchedRows.push({
        id: row.id,
        name: typeof row.name === 'string' ? row.name : '',
        brand: typeof row.brand === 'string' ? row.brand : null,
        category: typeof row.category === 'string' ? row.category : null,
        prep_state: typeof row.prep_state === 'string' ? row.prep_state : null,
        basis: typeof row.basis === 'string' ? row.basis : null,
        serving_g: typeof row.serving_g === 'number' && Number.isFinite(row.serving_g) ? row.serving_g : null,
        serving_ml: typeof row.serving_ml === 'number' && Number.isFinite(row.serving_ml) ? row.serving_ml : null,
        kcal: typeof row.kcal === 'number' && Number.isFinite(row.kcal) ? row.kcal : 0,
        search_priority: typeof row.search_priority === 'number' && Number.isFinite(row.search_priority)
          ? row.search_priority
          : 0.5,
        protein_g: typeof row.protein_g === 'number' && Number.isFinite(row.protein_g) ? row.protein_g : 0,
        carbs_g: typeof row.carbs_g === 'number' && Number.isFinite(row.carbs_g) ? row.carbs_g : 0,
        sugar_g: typeof row.sugar_g === 'number' && Number.isFinite(row.sugar_g) ? row.sugar_g : null,
        fiber_g: typeof row.fiber_g === 'number' && Number.isFinite(row.fiber_g) ? row.fiber_g : null,
        serving_kcal: typeof row.serving_kcal === 'number' && Number.isFinite(row.serving_kcal) ? row.serving_kcal : 0,
      });
    };

    for (const row of rawMatchedRows) pushRow(row);
    for (const batch of altRowBatches) {
      for (const row of batch) pushRow(row);
    }
    for (const row of exactLiteralFoodPins) pushRow(row);
    for (const row of exactLiteralAliasPins) pushRow(row);
    for (const row of exactFoodPins) pushRow(row);
    for (const row of exactAliasPins) pushRow(row);

    const maxBranchHits = Math.max(rawMatchedRows.length, ...altRowBatches.map((b) => b.length));
    if (matchedRows.length === 0) {
      const empty = { hits: [], rawHitCount: maxBranchHits };
      this.cacheScoredHits(cacheKey, empty);
      return empty;
    }

    // Step 2: Fetch aliases ONLY for the capped candidate IDs (never re-run FTS MATCH).
    const aliasesByFoodId = await this.fetchAliasesByIds(matchedRows.map((row) => row.id));

    const total = matchedRows.length;
    const scored: ScoredFtsHit[] = [];
    for (let bm25Rank = 0; bm25Rank < matchedRows.length; bm25Rank++) {
      const row = matchedRows[bm25Rank]!;
      const rowInput = {
        name: row.name,
        brand: row.brand,
        category: row.category,
        aliases: aliasesByFoodId.get(row.id) ?? [],
      };
      let evaluated = evaluateFoodMatch(rowInput, {
        needle: plan.needle,
        literalNeedle: plan.literalNeedle,
        requiredTokens: plan.requiredTokens,
        softTokens: plan.softTokens,
        isRelaxedFallback: plan.isRelaxedFallback,
      });
      // If compound join/split alternatives were queried, allow them as secondary (never outranking exact literal matches).
      if (plan.alternateQueries && plan.alternateQueries.length > 0 && evaluated.matchedRequiredCount < plan.requiredTokens.length) {
        for (const alt of plan.alternateQueries) {
          const altEval = evaluateFoodMatch(rowInput, {
            needle: alt.requiredTokens.map((t) => t.original).join(' '),
            requiredTokens: alt.requiredTokens,
            softTokens: plan.softTokens,
            isRelaxedFallback: plan.isRelaxedFallback,
          });
          if (altEval.matchedRequiredCount >= alt.requiredTokens.length && altEval.matchClass < evaluated.matchClass) {
            // Keep compound rewrites at least class 3 so literal exact/prefix matches always win.
            const cappedClass = (altEval.matchClass < 3 ? 3 : altEval.matchClass) as SearchMatchClass;
            evaluated = {
              ...altEval,
              matchClass: cappedClass,
              matchTier: cappedClass <= 1 ? 0 : cappedClass === 2 ? 1 : cappedClass <= 5 ? 2 : 3,
              matchedRequiredCount: Math.max(evaluated.matchedRequiredCount, plan.requiredTokens.length),
            };
          }
        }
      }
      // Enforce minimum token coverage (rejects script-split mismatches on strict path & single-word junk on multi-word fallback).
      if (plan.requiredTokens.length > 0 && evaluated.matchedRequiredCount < plan.minRequiredMatches) {
        continue;
      }

      const bm25Percentile = ((total - bm25Rank) / Math.max(1, total)) * 8;
      const relevanceScore = evaluated.coverageScore;
      const withinPackScore = row.search_priority * 6 + bm25Percentile;
      const prepStateMatch = plan.prep !== undefined && row.prep_state === plan.prep;
      const effectiveKcal = computeMinimalRowServingKcal(row, plan.requestedQuantity);

      scored.push({
        id: row.id,
        nameNorm: normalizeSearchText(row.name),
        brandNorm: row.brand ? normalizeSearchText(row.brand) : '',
        bm25Rank,
        matchClass: evaluated.matchClass,
        tier: evaluated.matchTier,
        editDistance: evaluated.editDistance,
        matchedVia: evaluated.matchedVia,
        relevanceScore,
        withinPackScore,
        matchedAlias: evaluated.matchedAlias,
        prepStateMatch,
        isDuplicateName: false,
        hasSameNamePeer: false,
        proteinG: row.protein_g,
        carbsG: row.carbs_g,
        sugarG: row.sugar_g,
        fiberG: row.fiber_g,
        servingKcal: effectiveKcal,
      });
    }

    const finalScored = sortAndDemoteScoredHits(scored, plan.intent);
    const result = { hits: finalScored, rawHitCount: maxBranchHits };
    this.cacheScoredHits(cacheKey, result);
    return result;
  }

  /**
   * Fast popularity-ordered sample foods (zero FTS; used for Today suggestions).
   * Paginates past malformed or ineligible pantry/drink rows when `mealOnly` is enabled.
   */
  async listSampleFoods(limit: number, options: { mealOnly?: boolean } = {}): Promise<FoodRecord[]> {
    if (!Number.isInteger(limit) || limit < 1) return [];
    const whereClause = options.mealOnly
      ? `WHERE kcal >= 40
         AND lower(coalesce(category, '')) NOT GLOB '*oil*'
         AND lower(coalesce(category, '')) NOT GLOB '*fat*'
         AND lower(coalesce(category, '')) NOT GLOB '*condiment*'
         AND lower(coalesce(category, '')) NOT GLOB '*spice*'
         AND lower(coalesce(category, '')) NOT GLOB '*beverage*'
         AND lower(coalesce(category, '')) NOT GLOB '*drink*'
         AND lower(coalesce(category, '')) NOT GLOB '*water*'`
      : '';

    const chunkSize = Math.max(limit * 2, 24);
    const foods: FoodRecord[] = [];
    const seenIds = new Set<string>();
    let offset = 0;

    while (foods.length < limit) {
      const rows = await this.db.getAllAsync<Record<string, unknown>>(
        `SELECT * FROM foods ${whereClause} ORDER BY rowid LIMIT ? OFFSET ?`,
        chunkSize,
        offset,
      );
      if (rows.length === 0) break;
      const validIds = rows.filter((r) => typeof r.id === 'string' && !seenIds.has(r.id)).map((r) => String(r.id));
      const unitsById = validIds.length > 0 ? await this.fetchUnitsByIds(validIds) : new Map<string, FoodUnit[]>();
      for (const row of rows) {
        if (foods.length >= limit) break;
        if (typeof row.id !== 'string' || seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        try {
          const parsed = this.parseFoodRow(row, unitsById.get(row.id) ?? []);
          if (
            options.mealOnly &&
            ((parsed.nutrients.kcal ?? 0) < 40 ||
              /oil|fat|condiment|spice|beverage|drink|water/i.test(parsed.category ?? '') ||
              /\b(oil|butter|ghee|salt|water|coffee|tea)\b/i.test(parsed.name))
          ) {
            continue;
          }
          foods.push(parsed);
        } catch {
          // Isolate malformed rows and continue paginating.
        }
      }
      if (rows.length < chunkSize) break;
      offset += rows.length;
    }
    return foods;
  }

  async getByIds(ids: readonly string[]): Promise<FoodRecord[]> {
    const { rowsById, unitsById } = await this.fetchRowsAndUnitsByIds(ids);
    const foods: FoodRecord[] = [];
    for (const [id, row] of rowsById) {
      try { foods.push(this.parseFoodRow(row, unitsById.get(id) ?? [])); }
      catch { /* A malformed record should only fall back to its own snapshot. */ }
    }
    return foods;
  }

  async getById(id: string): Promise<FoodRecord | null> {
    const row = await this.db.getFirstAsync<Record<string, unknown>>('SELECT * FROM foods WHERE id=?', id);
    return row ? this.hydrate(row) : null;
  }

  /** Executes a standalone nutrient-intent query against indexed v2 nutrient columns with exhaustion-safe pagination. */
  async searchNutrientIntentOnly(intent: NutrientIntentQuery, limit: number): Promise<SearchCandidate[]> {
    const { clause, params } = buildIntentSqlFilter(intent);
    const whereSql = clause ? `WHERE ${clause}` : '';

    let orderSql = 'ORDER BY search_priority DESC, id ASC';
    switch (intent.sortBy) {
      case 'protein_desc':
        orderSql = 'ORDER BY protein_g DESC, serving_kcal ASC, id ASC';
        break;
      case 'carbs_asc':
        orderSql = 'ORDER BY carbs_g ASC, protein_g DESC, id ASC';
        break;
      case 'serving_kcal_asc':
        orderSql = 'ORDER BY serving_kcal ASC, protein_g DESC, id ASC';
        break;
      case 'fiber_desc':
        orderSql = 'ORDER BY fiber_g DESC, serving_kcal ASC, id ASC';
        break;
      case 'sugar_asc':
        orderSql = 'ORDER BY sugar_g ASC, serving_kcal ASC, id ASC';
        break;
    }

    const chunkSize = Math.max(limit, 32);
    const collected: SearchCandidate[] = [];
    const seenIds = new Set<string>();
    let offset = 0;

    while (collected.length < limit) {
      const rows = await this.db.getAllAsync<Record<string, unknown>>(
        `SELECT * FROM foods ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
        ...params,
        chunkSize,
        offset,
      );
      if (rows.length === 0) break;

      const batchRows: { id: string; row: Record<string, unknown> }[] = [];
      for (const row of rows) {
        if (typeof row.id !== 'string' || seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        batchRows.push({ id: row.id, row });
      }

      const unitsById = batchRows.length > 0
        ? await this.fetchUnitsByIds(batchRows.map((entry) => entry.id))
        : new Map<string, FoodUnit[]>();

      for (const { id, row } of batchRows) {
        if (collected.length >= limit) break;
        try {
          const food = this.parseFoodRow(row, unitsById.get(id) ?? []);
          if (!matchesNutrientIntent(food, intent)) continue;
          collected.push({
            food,
            bucket: this.bucket,
            sourceLabel: this.meta.name,
            packPriority: this.priority,
            matchTier: 0,
            matchClass: 0,
            editDistance: 0,
            matchedVia: 'intent',
            withinPackScore: 100 - collected.length,
            prepStateMatch: false,
            withinPackRank: collected.length,
            matchedAlias: null,
          });
        } catch {
          // Isolate malformed rows so valid matches still paginate cleanly.
        }
      }
      if (rows.length < chunkSize) break;
      offset += rows.length;
    }
    return collected;
  }

  /** Runs a pre-built query plan (used by `FoodSourceRegistry` with the merged vocabulary). */
  async searchPrepared(plan: PackSearchPlan, limit: number): Promise<SearchCandidate[]> {
    if (!plan.ftsClause) return [];
    let windowSize = computeCandidateWindow(limit);

    while (true) {
      const { hits: baseScored, rawHitCount } = await this.loadScoredHits(plan, windowSize);
      const collected: SearchCandidate[] = [];

      // When both nutrient intent and an explicit requested quantity are active (e.g. "2 bars chocolate under 600 kcal"
      // or "2 cups rice under 100 kcal"), hydrate candidate units (pack + personal + global), compute exact
      // requested-portion calories, filter ineligible foods, and THEN sort and demote duplicates before truncating.
      if (plan.intent && plan.requestedQuantity) {
        const { rowsById, unitsById } = await this.fetchRowsAndUnitsByIds(baseScored.map((item) => item.id));
        const eligiblePairs: { hit: ScoredFtsHit; food: FoodRecord }[] = [];
        for (const item of baseScored) {
          const fullRow = rowsById.get(item.id);
          if (!fullRow) continue;
          try {
            const food = this.parseFoodRow(fullRow, unitsById.get(item.id) ?? []);
            const personal = plan.personalUnitsById?.get(item.id);
            const withPersonal = personal?.length
              ? { ...food, units: mergeFoodUnits(food.units, personal) }
              : food;
            const evalFood = plan.globalUnits?.length
              ? { ...withPersonal, units: appendFallbackFoodUnits(withPersonal.units, plan.globalUnits) }
              : withPersonal;
            if (!matchesNutrientIntent(evalFood, plan.intent, plan.requestedQuantity)) continue;
            const exactKcal = effectiveServingKcal(evalFood, plan.requestedQuantity);
            const boost = plan.historyBoostById?.get(item.id) ?? 0;
            eligiblePairs.push({
              hit: {
                ...item,
                servingKcal: exactKcal,
                ...(boost > 0 ? { withinPackScore: item.withinPackScore + boost } : {}),
              },
              food,
            });
          } catch {
            // Isolate individual malformed rows so valid matches still paginate cleanly.
          }
        }
        const foodById = new Map(eligiblePairs.map((pair) => [pair.hit.id, pair.food]));
        const rankedEligible = sortAndDemoteScoredHits(
          eligiblePairs.map((pair) => pair.hit),
          plan.intent,
        );
        for (const item of rankedEligible) {
          if (collected.length >= limit) break;
          const food = foodById.get(item.id);
          if (!food) continue;
          collected.push({
            food,
            bucket: this.bucket,
            sourceLabel: this.meta.name,
            packPriority: this.priority,
            matchTier: item.tier,
            matchClass: item.matchClass,
            editDistance: item.editDistance,
            matchedVia: item.matchedVia,
            relevanceScore: item.relevanceScore,
            withinPackScore: item.withinPackScore,
            ...(item.isDuplicateName ? { isDuplicateName: true } : {}),
            ...(item.hasSameNamePeer ? { hasSameNamePeer: true } : {}),
            prepStateMatch: item.prepStateMatch,
            withinPackRank: item.bm25Rank,
            matchedAlias: item.matchedAlias,
          });
        }
      } else {
        const historyBoosts = plan.historyBoostById;
        const scored = historyBoosts && historyBoosts.size > 0
          ? sortAndDemoteScoredHits(
              baseScored.map((hit) => {
                const boost = historyBoosts.get(hit.id) ?? 0;
                return boost > 0 ? { ...hit, withinPackScore: hit.withinPackScore + boost } : hit;
              }),
              plan.intent,
            )
          : baseScored;
        let cursor = 0;

        while (collected.length < limit && cursor < scored.length) {
          const needed = limit - collected.length;
          const batchSize = Math.max(needed, 16);
          const batch = scored.slice(cursor, cursor + batchSize);
          cursor += batch.length;
          const { rowsById, unitsById } = await this.fetchRowsAndUnitsByIds(batch.map((item) => item.id));
          for (const item of batch) {
            if (collected.length >= limit) break;
            const fullRow = rowsById.get(item.id);
            if (!fullRow) continue;
            try {
              const food = this.parseFoodRow(fullRow, unitsById.get(item.id) ?? []);
              if (plan.intent && !matchesNutrientIntent(food, plan.intent, plan.requestedQuantity)) continue;
              collected.push({
                food,
                bucket: this.bucket,
                sourceLabel: this.meta.name,
                packPriority: this.priority,
                matchTier: item.tier,
                matchClass: item.matchClass,
                editDistance: item.editDistance,
                matchedVia: item.matchedVia,
                relevanceScore: item.relevanceScore,
                withinPackScore: item.withinPackScore,
                ...(item.isDuplicateName ? { isDuplicateName: true } : {}),
                ...(item.hasSameNamePeer ? { hasSameNamePeer: true } : {}),
                prepStateMatch: item.prepStateMatch,
                withinPackRank: item.bm25Rank,
                matchedAlias: item.matchedAlias,
              });
            } catch {
              // Isolate individual malformed rows so valid matches still paginate cleanly.
            }
          }
        }
      }

      // If we filled `limit`, or the FTS source itself wasn't saturated, or we hit the max safety cap, return.
      if (collected.length >= limit || rawHitCount < windowSize || windowSize >= MAX_CANDIDATE_WINDOW) {
        return collected;
      }
      windowSize = Math.min(MAX_CANDIDATE_WINDOW, windowSize * 2);
    }
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchCandidate[]> {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Search limit must be a positive integer');
    if (options.kind === 'meal') return [];

    const calorieQuery = options.exactMeals ? null : parseCalorieQuery(query, options.energyUnit);
    if (calorieQuery) {
      const orderSql = calorieQuery.isRange
        ? 'ORDER BY serving_kcal ASC, id ASC'
        : 'ORDER BY ABS(serving_kcal - ?) ASC, id ASC';
      const baseParams = calorieQuery.isRange
        ? [calorieQuery.minKcal, calorieQuery.maxKcal]
        : [calorieQuery.minKcal, calorieQuery.maxKcal, calorieQuery.targetKcal];
      const chunkSize = Math.max(limit, 32);
      const collected: SearchCandidate[] = [];
      const seenIds = new Set<string>();
      let offset = 0;

      while (collected.length < limit) {
        const rows = await this.db.getAllAsync<Record<string, unknown>>(
          `SELECT * FROM foods WHERE serving_kcal BETWEEN ? AND ? ${orderSql} LIMIT ? OFFSET ?`,
          ...baseParams,
          chunkSize,
          offset,
        );
        if (rows.length === 0) break;

        const batchRows: { id: string; row: Record<string, unknown> }[] = [];
        for (const row of rows) {
          if (typeof row.id !== 'string' || seenIds.has(row.id)) continue;
          seenIds.add(row.id);
          batchRows.push({ id: row.id, row });
        }

        const unitsById = batchRows.length > 0
          ? await this.fetchUnitsByIds(batchRows.map((entry) => entry.id))
          : new Map<string, FoodUnit[]>();

        for (const { id, row } of batchRows) {
          try {
            const food = this.parseFoodRow(row, unitsById.get(id) ?? []);
            const tier = calorieMatchTier(defaultServingKcal(food), calorieQuery);
            collected.push({
              food,
              bucket: this.bucket,
              sourceLabel: this.meta.name,
              packPriority: this.priority,
              matchTier: tier,
              matchClass: tier === 0 ? 0 : tier === 1 ? 2 : tier === 2 ? 4 : 8,
              editDistance: 0,
              matchedVia: 'calorie',
              withinPackScore: 100 - collected.length,
              prepStateMatch: false,
              withinPackRank: collected.length,
              matchedAlias: null,
            });
            if (collected.length >= limit) break;
          } catch {
            // Isolate individual malformed rows so valid matches still paginate cleanly.
          }
        }
        if (rows.length < chunkSize) break;
        offset += rows.length;
      }
      return collected;
    }

    const intent = options.exactMeals ? null : parseNutrientIntentQuery(query, options.energyUnit);
    if (intent && !intent.residualQuery) {
      return this.searchNutrientIntentOnly(intent, limit);
    }

    const baseQuery = intent?.residualQuery || query;
    const quantityQuery = options.exactMeals ? null : parseQuantityQuery(baseQuery);
    const effectiveQuery = quantityQuery?.residualQuery || baseQuery;
    const classified = classifyQueryTokens(effectiveQuery);
    if (classified.required.length === 0) return [];

    const allowFuzzy = !options.disableTypoCorrection && !options.exactMeals;
    const isShortPrefix = classified.required.length === 1 && classified.required[0]!.length <= 2;
    const vocab = !isShortPrefix ? await this.getLocalVocabIndex() : new MergedVocabIndex([], 0);
    const expandedBase = classified.required.map((token, idx) =>
      vocab.expandToken(token, {
        isLast: idx === classified.required.length - 1,
        allowFuzzy,
      }),
    );
    const totalDocs = Math.max(vocab.corpusDocCount, vocab.maxDocCount, 5);
    const expanded = await Promise.all(
      expandedBase.map(async (exp) => {
        const dfTerms = exp.correction
          ? [exp.correction]
          : exp.variants.filter((v) => v.via === 'exact' || v.via === 'stem').map((v) => v.term);
        const df = await this.getTermDocCount(dfTerms.length > 0 ? dfTerms : [exp.original]);
        const weight = Math.log((totalDocs + 1) / (df + 1)) + 1;
        return { ...exp, weight };
      }),
    );

    const ftsClause = isShortPrefix
      ? `({name} : ^${escapeFtsTerm(classified.required[0]!)}* OR {brand} : ^${escapeFtsTerm(classified.required[0]!)}*)`
      : buildFtsMatchClause(expanded, 'AND');

    const plan: PackSearchPlan = {
      rawQuery: effectiveQuery,
      needle: normalizeSearchText(effectiveQuery),
      literalNeedle: normalizeSearchText(baseQuery),
      requiredTokens: expanded,
      softTokens: classified.soft,
      ftsClause,
      prep: preferredPreparation(effectiveQuery, options.preferredPrepState),
      vocabVersion: vocab.version,
      isShortPrefix,
      isRelaxedFallback: false,
      minRequiredMatches: expanded.length,
      intent,
      requestedQuantity: quantityQuery?.quantity ?? null,
    };

    const hits = await this.searchPrepared(plan, limit);
    if (hits.length > 0 || expanded.length <= 1 || isShortPrefix) return hits;

    const minFallbackMatches = expanded.length <= 2 ? 1 : Math.max(2, Math.ceil(expanded.length * 0.6));
    const relaxedClause = buildFtsMatchClause(expanded, 'OR');
    if (!relaxedClause || relaxedClause === ftsClause) return [];
    return this.searchPrepared(
      { ...plan, ftsClause: relaxedClause, isRelaxedFallback: true, minRequiredMatches: minFallbackMatches },
      limit,
    );
  }

  async lookupBarcode(code: NormalizedBarcode): Promise<FoodRecord | null> {
    const rows = await this.db.getAllAsync<{ food_id: string; raw_code: string; symbology: string; gtin14: string | null }>(
      'SELECT food_id,raw_code,symbology,gtin14 FROM food_barcodes WHERE gtin14=? OR raw_code=? ORDER BY id',
      code.gtin14,
      code.rawCode,
    );
    for (const row of rows) {
      if (row.gtin14 === code.gtin14) return this.getById(row.food_id);
      try {
        if (normalizeBarcode(row.raw_code, row.symbology).gtin14 === code.gtin14) return this.getById(row.food_id);
      } catch {
        /* A malformed raw-only pack row cannot resolve this valid scan. */
      }
    }
    return null;
  }

  async close(): Promise<void> {
    await this.db.closeAsync();
  }
}
