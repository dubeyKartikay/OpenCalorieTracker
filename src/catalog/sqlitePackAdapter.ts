import { foodRecordSchema, normalizeBarcode, nutrientKeys, packMetaSchema } from '../domain';
import type { FoodRecord, FoodUnit, NormalizedBarcode, PackMeta } from '../domain';
import type { SqlDatabase } from '../storage/driver';
import { calorieMatchTier, defaultServingKcal, parseCalorieQuery } from './calorieQuery';
import { matchTierNormalized, normalizeSearchText, preferredPreparation, queryTokens } from './ranker';
import type { FoodSourceAdapter, SearchCandidate, SearchOptions } from './types';

export async function validatePackDatabase(db: SqlDatabase): Promise<PackMeta> {
  const required = ['pack_meta', 'foods', 'food_aliases', 'food_units', 'food_barcodes', 'foods_fts'];
  const tables = await db.getAllAsync<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
  for (const name of required) if (!tables.some((table) => table.name === name)) throw new Error(`Invalid pack: missing table ${name}`);
  // Select only contract metadata; pack-builder also stores built_at and food_count.
  const metas = await db.getAllAsync<PackMeta>('SELECT pack_id,name,version,kind,region,license,attribution_text,attribution_url,schema_version FROM pack_meta');
  if (metas.length !== 1) throw new Error('Invalid pack: expected one metadata row');
  const meta = packMetaSchema.parse(metas[0]);
  if (meta.schema_version !== 1) throw new Error(`Unsupported pack schema version: ${meta.schema_version}`);
  const fts = await db.getFirstAsync<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='foods_fts'");
  if (!fts || !/USING\s+fts5\s*\(/i.test(fts.sql)) throw new Error('Invalid pack: foods_fts must use FTS5');
  await db.getAllAsync("SELECT food_id,bm25(foods_fts) FROM foods_fts WHERE foods_fts MATCH ? LIMIT 1", '"octpackvalidationprobe"*');
  // Verify the exact columns and ordering queries needed by the reader before mounting.
  await db.getAllAsync(`SELECT id,name,brand,category,prep_state,basis,serving_g,serving_ml,${nutrientKeys.join(',')} FROM foods ORDER BY id LIMIT 0`);
  await db.getAllAsync('SELECT id,food_id,alias,lang FROM food_aliases ORDER BY id LIMIT 0');
  await db.getAllAsync('SELECT id,food_id,label,grams,ml FROM food_units ORDER BY id LIMIT 0');
  await db.getAllAsync('SELECT id,food_id,raw_code,symbology,gtin14 FROM food_barcodes ORDER BY id LIMIT 0');
  return meta;
}

/** Tokenize user text, quote every token, then add only our own prefix/OR operators. */
export function sanitizeFtsQuery(query: string): string {
  return [...new Set(queryTokens(query))].map((token) => `"${token.replace(/"/g, '""')}"*`).join(' OR ');
}

interface ScoredFtsHit {
  id: string;
  bm25Rank: number;
  tier: SearchCandidate['matchTier'];
  matchedAlias: string | null;
  prepStateMatch: boolean;
}

const FTS_RANK_CACHE_MAX = 16;
const SQL_IN_BATCH_SIZE = 200;

export class SqlitePackAdapter implements FoodSourceAdapter {
  readonly bucket = 'database' as const;
  readonly sourceId: string;
  private readonly ftsRankCache = new Map<string, ScoredFtsHit[]>();
  private hasAliasesCache: boolean | null = null;

  constructor(private readonly db: SqlDatabase, private readonly meta: PackMeta, public priority = 100) { this.sourceId = meta.pack_id; }
  static async create(db: SqlDatabase, priority = 100): Promise<SqlitePackAdapter> { return new SqlitePackAdapter(db, await validatePackDatabase(db), priority); }
  async getMeta(): Promise<PackMeta> { return { ...this.meta }; }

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

  /** Batch-loads `foods` and `food_units` rows via SQL `IN (...)`; SQL/I/O errors propagate to the caller. */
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

  private async packHasAliases(): Promise<boolean> {
    if (this.hasAliasesCache !== null) return this.hasAliasesCache;
    const row = await this.db.getFirstAsync<{ found: number }>('SELECT 1 AS found FROM food_aliases LIMIT 1');
    this.hasAliasesCache = row !== null;
    return this.hasAliasesCache;
  }

  private cacheScoredHits(cacheKey: string, hits: ScoredFtsHit[]): void {
    if (this.ftsRankCache.has(cacheKey)) {
      this.ftsRankCache.delete(cacheKey);
    } else if (this.ftsRankCache.size >= FTS_RANK_CACHE_MAX) {
      const oldestKey = this.ftsRankCache.keys().next().value;
      if (oldestKey !== undefined) this.ftsRankCache.delete(oldestKey);
    }
    this.ftsRankCache.set(cacheKey, hits);
  }

  private async loadScoredFtsHits(
    fts: string,
    query: string,
    prep: ReturnType<typeof preferredPreparation>,
  ): Promise<ScoredFtsHit[]> {
    const needle = normalizeSearchText(query);
    const cacheKey = `${fts}\0${needle}\0${prep ?? ''}`;
    const cached = this.ftsRankCache.get(cacheKey);
    if (cached) {
      // Refresh LRU position.
      this.ftsRankCache.delete(cacheKey);
      this.ftsRankCache.set(cacheKey, cached);
      return cached;
    }

    const rawMatchedRows = await this.db.getAllAsync<{
      id: unknown;
      name: unknown;
      prep_state: unknown;
      within_score: number;
    }>(
      `SELECT foods.id, foods.name, foods.prep_state, bm25(foods_fts) AS within_score
        FROM foods_fts JOIN foods ON foods.id=foods_fts.food_id
        WHERE foods_fts MATCH ?
        ORDER BY within_score, foods.id`,
      fts,
    );
    if (rawMatchedRows.length === 0) {
      this.cacheScoredHits(cacheKey, []);
      return [];
    }

    const seenFoodIds = new Set<string>();
    const matchedRows: { id: string; name: string; prep_state: string | null }[] = [];
    for (const row of rawMatchedRows) {
      if (typeof row.id !== 'string' || seenFoodIds.has(row.id)) continue;
      seenFoodIds.add(row.id);
      matchedRows.push({
        id: row.id,
        name: typeof row.name === 'string' ? row.name : '',
        prep_state: typeof row.prep_state === 'string' ? row.prep_state : null,
      });
    }

    const aliasesByFoodId = new Map<string, string[]>();
    if (await this.packHasAliases()) {
      const aliasRows = await this.db.getAllAsync<{ food_id: unknown; alias: unknown }>(
        `SELECT fa.food_id, fa.alias
          FROM food_aliases fa
          WHERE fa.food_id IN (SELECT DISTINCT food_id FROM foods_fts WHERE foods_fts MATCH ?)
          ORDER BY fa.food_id, fa.id`,
        fts,
      );
      for (const row of aliasRows) {
        if (typeof row.food_id !== 'string' || typeof row.alias !== 'string') continue;
        const list = aliasesByFoodId.get(row.food_id);
        if (list) list.push(row.alias);
        else aliasesByFoodId.set(row.food_id, [row.alias]);
      }
    }

    const needleTokens = needle ? needle.split(' ') : [];
    const scored: ScoredFtsHit[] = matchedRows.map((row, bm25Rank) => {
      const nameTier = matchTierNormalized(row.name, needle, needleTokens);
      const aliases = aliasesByFoodId.get(row.id);
      let bestAlias: { alias: string; tier: SearchCandidate['matchTier'] } | undefined;
      if (aliases) {
        for (const alias of aliases) {
          const tier = matchTierNormalized(alias, needle, needleTokens);
          if (!bestAlias || tier < bestAlias.tier) {
            bestAlias = { alias, tier };
            if (tier === 0) break;
          }
        }
      }
      const tier = Math.min(nameTier, bestAlias?.tier ?? 3) as SearchCandidate['matchTier'];
      const matchedAlias = bestAlias && bestAlias.tier <= nameTier ? bestAlias.alias : null;
      const prepStateMatch = prep !== undefined && row.prep_state === prep;
      return {
        id: row.id,
        bm25Rank,
        tier,
        matchedAlias,
        prepStateMatch,
      };
    });

    scored.sort((a, b) =>
      a.tier - b.tier ||
      Number(b.prepStateMatch) - Number(a.prepStateMatch) ||
      a.bm25Rank - b.bm25Rank ||
      a.id.localeCompare(b.id),
    );
    this.cacheScoredHits(cacheKey, scored);
    return scored;
  }

  async getById(id: string): Promise<FoodRecord | null> {
    const row = await this.db.getFirstAsync<Record<string, unknown>>('SELECT * FROM foods WHERE id=?', id);
    return row ? this.hydrate(row) : null;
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
          `SELECT * FROM (
            SELECT foods.*,
              CASE
                WHEN basis = 'per_serving' THEN kcal
                WHEN basis = 'per_100ml' THEN kcal * (CASE WHEN serving_ml > 0 THEN serving_ml ELSE 100.0 END) / 100.0
                ELSE kcal * (CASE WHEN serving_g > 0 THEN serving_g ELSE 100.0 END) / 100.0
              END AS serving_kcal
            FROM foods
          ) WHERE serving_kcal BETWEEN ? AND ? ${orderSql} LIMIT ? OFFSET ?`,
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

        // Load units outside schema validation catch so SQL/I/O failures surface to the registry.
        const unitsById = new Map<string, FoodUnit[]>();
        if (batchRows.length > 0) {
          const ids = batchRows.map((entry) => entry.id);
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
        }

        for (const { id, row } of batchRows) {
          try {
            const food = this.parseFoodRow(row, unitsById.get(id) ?? []);
            collected.push({
              food,
              bucket: this.bucket,
              sourceLabel: this.meta.name,
              packPriority: this.priority,
              matchTier: calorieMatchTier(defaultServingKcal(food), calorieQuery),
              matchedAlias: null,
              prepStateMatch: false,
              withinPackRank: collected.length,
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

    const fts = sanitizeFtsQuery(query);
    if (!fts) return [];

    const prep = preferredPreparation(query, options.preferredPrepState);
    const scored = await this.loadScoredFtsHits(fts, query, prep);
    if (scored.length === 0) return [];

    const collected: SearchCandidate[] = [];
    let cursor = 0;
    while (collected.length < limit && cursor < scored.length) {
      const needed = limit - collected.length;
      const batch = scored.slice(cursor, cursor + Math.max(needed, 16));
      cursor += batch.length;
      const { rowsById, unitsById } = await this.fetchRowsAndUnitsByIds(batch.map((item) => item.id));
      for (const item of batch) {
        if (collected.length >= limit) break;
        const fullRow = rowsById.get(item.id);
        if (!fullRow) continue;
        try {
          const food = this.parseFoodRow(fullRow, unitsById.get(item.id) ?? []);
          collected.push({
            food,
            bucket: this.bucket,
            sourceLabel: this.meta.name,
            packPriority: this.priority,
            matchTier: item.tier,
            matchedAlias: item.matchedAlias,
            prepStateMatch: item.prepStateMatch,
            withinPackRank: item.bm25Rank,
          });
        } catch {
          // Isolate individual malformed rows so valid matches still paginate cleanly.
        }
      }
    }
    return collected;
  }
  async lookupBarcode(code: NormalizedBarcode): Promise<FoodRecord | null> {
    const rows = await this.db.getAllAsync<{ food_id: string; raw_code: string; symbology: string; gtin14: string | null }>(
      'SELECT food_id,raw_code,symbology,gtin14 FROM food_barcodes WHERE gtin14=? OR raw_code=? ORDER BY id', code.gtin14, code.rawCode);
    for (const row of rows) {
      if (row.gtin14 === code.gtin14) return this.getById(row.food_id);
      // Legacy raw-only rows still need symbology disambiguation (UPC-E != EAN-8).
      // Normalize spelling variants such as UPC-E/upc_e rather than comparing strings.
      try {
        if (normalizeBarcode(row.raw_code, row.symbology).gtin14 === code.gtin14) return this.getById(row.food_id);
      } catch { /* A malformed raw-only pack row cannot resolve this valid scan. */ }
    }
    return null;
  }
  async close(): Promise<void> { await this.db.closeAsync(); }
}
