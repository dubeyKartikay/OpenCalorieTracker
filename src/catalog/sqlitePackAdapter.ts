import { foodRecordSchema, normalizeBarcode, nutrientKeys, packMetaSchema } from '../domain';
import type { FoodRecord, FoodUnit, NormalizedBarcode, PackMeta } from '../domain';
import type { SqlDatabase } from '../storage/driver';
import { calorieMatchTier, defaultServingKcal, parseCalorieQuery } from './calorieQuery';
import { matchTier, preferredPreparation, queryTokens } from './ranker';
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

export class SqlitePackAdapter implements FoodSourceAdapter {
  readonly bucket = 'database' as const;
  readonly sourceId: string;
  constructor(private readonly db: SqlDatabase, private readonly meta: PackMeta, public priority = 100) { this.sourceId = meta.pack_id; }
  static async create(db: SqlDatabase, priority = 100): Promise<SqlitePackAdapter> { return new SqlitePackAdapter(db, await validatePackDatabase(db), priority); }
  async getMeta(): Promise<PackMeta> { return { ...this.meta }; }
  private async hydrate(row: Record<string, unknown>): Promise<FoodRecord> {
    const units = await this.db.getAllAsync<FoodUnit>('SELECT label,grams,ml FROM food_units WHERE food_id=? ORDER BY id', String(row.id));
    return foodRecordSchema.parse({
      id: row.id, name: row.name, brand: row.brand, category: row.category,
      prep_state: row.prep_state, basis: row.basis, serving_g: row.serving_g, serving_ml: row.serving_ml,
      nutrients: Object.fromEntries(nutrientKeys.map((key) => [key, row[key]])), units,
      provenance_kind: 'database', source_pack_id: this.meta.pack_id, source_id: row.id, source_version: this.meta.version,
    });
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
        for (const row of rows) {
          const rowId = String(row.id ?? '');
          if (!rowId || seenIds.has(rowId)) continue;
          seenIds.add(rowId);
          try {
            const food = await this.hydrate(row);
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

    // Fetch lightweight FTS5 hits ordered by BM25 score, deduplicate duplicate foods_fts
    // rows per food_id (keeping the best BM25 score), and score all matches within this pack
    // by the final within-pack comparator BEFORE truncating to `limit` for prefix stability.
    const rawMatchedRows = await this.db.getAllAsync<{
      id: string;
      name: string;
      prep_state: string | null;
      within_score: number;
    }>(
      `SELECT foods.id, foods.name, foods.prep_state, bm25(foods_fts) AS within_score
        FROM foods_fts JOIN foods ON foods.id=foods_fts.food_id
        WHERE foods_fts MATCH ?
        ORDER BY within_score, foods.id`,
      fts,
    );
    if (rawMatchedRows.length === 0) return [];
    const seenFoodIds = new Set<string>();
    const matchedRows: typeof rawMatchedRows = [];
    for (const row of rawMatchedRows) {
      if (seenFoodIds.has(row.id)) continue;
      seenFoodIds.add(row.id);
      matchedRows.push(row);
    }

    const aliasRows = await this.db.getAllAsync<{ food_id: string; alias: string }>(
      `SELECT fa.food_id, fa.alias
        FROM food_aliases fa
        WHERE fa.food_id IN (SELECT DISTINCT food_id FROM foods_fts WHERE foods_fts MATCH ?)
        ORDER BY fa.food_id, fa.id`,
      fts,
    );
    const aliasesByFoodId = new Map<string, string[]>();
    for (const row of aliasRows) {
      const list = aliasesByFoodId.get(row.food_id);
      if (list) list.push(row.alias);
      else aliasesByFoodId.set(row.food_id, [row.alias]);
    }

    const prep = preferredPreparation(query, options.preferredPrepState);
    const scored = matchedRows.map((row, bm25Rank) => {
      const nameTier = matchTier(String(row.name ?? ''), query);
      const aliases = aliasesByFoodId.get(row.id) ?? [];
      let bestAlias: { alias: string; tier: SearchCandidate['matchTier'] } | undefined;
      for (const alias of aliases) {
        const tier = matchTier(alias, query);
        if (!bestAlias || tier < bestAlias.tier) {
          bestAlias = { alias, tier };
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

    const collected: SearchCandidate[] = [];
    for (const item of scored) {
      if (collected.length >= limit) break;
      const fullRow = await this.db.getFirstAsync<Record<string, unknown>>('SELECT * FROM foods WHERE id=?', item.id);
      if (!fullRow) continue;
      try {
        const food = await this.hydrate(fullRow);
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
