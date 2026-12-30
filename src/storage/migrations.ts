import { generateId } from '../domain';
import type { SqlDatabase } from './driver';

export const USER_SCHEMA_VERSION = 5;

type MigrationStep = string | ((tx: SqlDatabase) => Promise<void>);

// Frozen v5 nutrient list. Rebuild only affected days from their snapshots to
// avoid accumulating rounding errors across edits, moves, restores and Undo.
// Guard json_extract with json_valid and cast to REAL so malformed historical
// snapshots or huge integer values cannot abort startup migrations or triggers.
const v5RequiredKeys = ['kcal', 'protein_g', 'carbs_g', 'fat_g'];
const v5Keys = [...v5RequiredKeys, 'fiber_g', 'sugar_g', 'sat_fat_g',
  'sodium_mg', 'calcium_mg', 'iron_mg', 'potassium_mg'];
const v5RawAmount = (key: string) => `json_extract(snapshot_json, '$.nutrients.${key}')`;
const v5Amount = (key: string) =>
  `CASE WHEN json_valid(snapshot_json) AND typeof(${v5RawAmount(key)}) IN ('integer','real') AND CAST(${v5RawAmount(key)} AS REAL) >= 0 AND CAST(${v5RawAmount(key)} AS REAL) < 1e308 THEN CAST(${v5RawAmount(key)} AS REAL) END`;
const v5ValidSnapshot = [
  'json_valid(snapshot_json)',
  ...v5RequiredKeys.map(key => `typeof(${v5RawAmount(key)}) IN ('integer','real') AND CAST(${v5RawAmount(key)} AS REAL) >= 0 AND CAST(${v5RawAmount(key)} AS REAL) < 1e308`),
].join(' AND ');
const v5Nutrients = v5Keys.map(key => `'${key}', SUM(${v5Amount(key)})`).join(',');
const v5Unknown = v5Keys.map(key => {
  const rawMissing = `json_extract(snapshot_json, '$.unknown_nutrient_counts.${key}')`;
  const missing = `CASE WHEN json_valid(snapshot_json) AND typeof(${rawMissing}) IN ('integer','real') THEN MIN(9007199254740991.0, MAX(0.0, CAST(${rawMissing} AS REAL))) ELSE 0.0 END`;
  return `'${key}', CAST(MIN(9007199254740991.0, SUM(MAX(CASE WHEN ${v5Amount(key)} IS NULL THEN 1.0 ELSE 0.0 END, ${missing}))) AS INTEGER)`;
}).join(',');
function refreshDays(condition: string) {
  return `
    DELETE FROM diary_daily_totals WHERE ${condition};
    INSERT INTO diary_daily_totals(date, totals_json)
    SELECT date, json_object('entryCount', COUNT(*), 'nutrients', json_object(${v5Nutrients}),
      'unknownCount', json_object(${v5Unknown}))
    FROM diary_entries WHERE draft_state='confirmed' AND ${v5ValidSnapshot} AND ${condition} GROUP BY date;
  `;
}

const migrations: MigrationStep[] = [String.raw`
CREATE TABLE diary_days (date TEXT PRIMARY KEY, completeness TEXT NOT NULL CHECK(completeness IN ('complete','partial','none')), updated_at TEXT NOT NULL);
CREATE TABLE diary_entries (id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE NOT NULL, date TEXT NOT NULL, occurred_at TEXT NOT NULL, time_zone TEXT NOT NULL, meal TEXT NOT NULL, draft_state TEXT NOT NULL CHECK(draft_state IN ('draft','confirmed')), snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX diary_entries_date_meal ON diary_entries(date, meal);
CREATE INDEX diary_entries_draft_state ON diary_entries(draft_state);
CREATE TABLE custom_foods (id TEXT PRIMARY KEY, name TEXT NOT NULL, brand TEXT, food_json TEXT NOT NULL, barcode_raw TEXT, barcode_symbology TEXT, barcode_gtin14 TEXT, updated_at TEXT NOT NULL);
CREATE INDEX custom_foods_gtin ON custom_foods(barcode_gtin14);
CREATE INDEX custom_foods_raw ON custom_foods(barcode_raw);
CREATE INDEX custom_foods_name ON custom_foods(lower(name));
CREATE TABLE recipes (id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL, recipe_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE recipe_batches (id TEXT PRIMARY KEY, recipe_id TEXT NOT NULL, recipe_version INTEGER NOT NULL, created_at TEXT NOT NULL, batch_json TEXT NOT NULL);
CREATE TABLE saved_meals (id TEXT PRIMARY KEY, name TEXT NOT NULL, meal_json TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT);
CREATE TABLE user_food_units (food_key TEXT NOT NULL, label TEXT NOT NULL, grams REAL, ml REAL, PRIMARY KEY(food_key,label), CHECK(grams IS NOT NULL OR ml IS NOT NULL));
CREATE TABLE learned_portions (food_key TEXT NOT NULL, unit TEXT NOT NULL, amount REAL NOT NULL, use_count INTEGER NOT NULL DEFAULT 1, last_used_at TEXT NOT NULL, PRIMARY KEY(food_key,unit,amount));
CREATE TABLE goal_periods (id TEXT PRIMARY KEY, effective_from_date TEXT NOT NULL, goal_json TEXT NOT NULL);
CREATE INDEX goal_periods_date ON goal_periods(effective_from_date);
CREATE TABLE weigh_ins (id TEXT PRIMARY KEY, date TEXT NOT NULL, measured_at TEXT NOT NULL, source TEXT NOT NULL, external_source_id TEXT UNIQUE, weigh_in_json TEXT NOT NULL);
CREATE TABLE installed_packs (pack_id TEXT PRIMARY KEY, file_path TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 100, meta_json TEXT NOT NULL, installed_at TEXT NOT NULL);
CREATE TABLE preferences (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
`, String.raw`
CREATE TABLE water_logs (id TEXT PRIMARY KEY, date TEXT NOT NULL, occurred_at TEXT NOT NULL, amount_ml REAL NOT NULL CHECK(amount_ml > 0));
CREATE INDEX water_logs_date ON water_logs(date);
CREATE TABLE health_sync_records (entry_id TEXT PRIMARY KEY, platform TEXT NOT NULL CHECK(platform IN ('apple_health','health_connect')), external_record_id TEXT NOT NULL, synced_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('synced','deleted')));
CREATE TABLE offline_photo_drafts (id TEXT PRIMARY KEY, date TEXT NOT NULL, meal TEXT NOT NULL, note TEXT NOT NULL, image_data_url TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX offline_photo_drafts_created ON offline_photo_drafts(created_at DESC);
`, String.raw`
DELETE FROM goal_periods WHERE rowid NOT IN (
  SELECT MAX(rowid) FROM goal_periods GROUP BY effective_from_date
);
DROP INDEX IF EXISTS goal_periods_date;
CREATE UNIQUE INDEX goal_periods_date ON goal_periods(effective_from_date);
`, async (tx) => {
  await tx.execAsync(
    'CREATE TABLE IF NOT EXISTS meal_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, meal_json TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT)',
  );
  const tables = new Set(
    (await tx.getAllAsync<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")).map(t => t.name),
  );
  if (tables.has('recipes')) {
    const rows = await tx.getAllAsync<{ id: string; name: string; version: number; recipe_json: string }>('SELECT id,name,version,recipe_json FROM recipes');
    for (const row of rows) {
      const parsed = JSON.parse(row.recipe_json) as Record<string, unknown>;
      const migrated = {
        id: row.id,
        name: typeof parsed.name === 'string' ? parsed.name : row.name,
        version: typeof parsed.version === 'number' ? parsed.version : row.version,
        ingredients: Array.isArray(parsed.ingredients) ? parsed.ingredients : [],
        cooked_weight_g: parsed.cooked_weight_g ?? null,
        servings_count: parsed.servings_count ?? null,
        notes: parsed.notes ?? null,
        pinned: Boolean(parsed.pinned ?? false),
        use_count: typeof parsed.use_count === 'number' ? parsed.use_count : 0,
        last_used_at: typeof parsed.last_used_at === 'string' ? parsed.last_used_at : null,
      };
      await tx.runAsync(
        'INSERT INTO meal_templates(id,name,meal_json,pinned,use_count,last_used_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
        migrated.id,
        migrated.name,
        JSON.stringify(migrated),
        Number(migrated.pinned),
        migrated.use_count,
        migrated.last_used_at,
      );
    }
    await tx.execAsync('DROP TABLE recipes');
  }
  if (tables.has('saved_meals')) {
    const existingIds = new Set(
      (await tx.getAllAsync<{ id: string }>('SELECT id FROM meal_templates')).map(r => r.id),
    );
    const rows = await tx.getAllAsync<{ id: string; name: string; meal_json: string; pinned: number; use_count: number; last_used_at: string | null }>(
      'SELECT id,name,meal_json,pinned,use_count,last_used_at FROM saved_meals',
    );
    for (const row of rows) {
      const parsed = JSON.parse(row.meal_json) as Record<string, unknown>;
      const ingredients = Array.isArray(parsed.ingredients)
        ? parsed.ingredients
        : Array.isArray(parsed.items)
          ? parsed.items
          : [];
      const templateId = existingIds.has(row.id) ? generateId() : row.id;
      existingIds.add(templateId);
      const migrated = {
        id: templateId,
        name: typeof parsed.name === 'string' ? parsed.name : row.name,
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        ingredients,
        cooked_weight_g: parsed.cooked_weight_g ?? null,
        servings_count: parsed.servings_count ?? null,
        notes: parsed.notes ?? null,
        pinned: Boolean(row.pinned),
        use_count: row.use_count ?? 0,
        last_used_at: row.last_used_at ?? null,
      };
      await tx.runAsync(
        'INSERT INTO meal_templates(id,name,meal_json,pinned,use_count,last_used_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
        migrated.id,
        migrated.name,
        JSON.stringify(migrated),
        Number(migrated.pinned),
        migrated.use_count,
        migrated.last_used_at,
      );
    }
    await tx.execAsync('DROP TABLE saved_meals');
  }
  // Remap legacy recipe:<id> keys in user_food_units and learned_portions to meal:<id>.
  await tx.execAsync(`
    INSERT OR IGNORE INTO user_food_units(food_key,label,grams,ml)
    SELECT 'meal:' || substr(food_key, 8), label, grams, ml
    FROM user_food_units
    WHERE food_key LIKE 'recipe:%';
    DELETE FROM user_food_units WHERE food_key LIKE 'recipe:%';
    INSERT OR IGNORE INTO learned_portions(food_key,unit,amount,use_count,last_used_at)
    SELECT 'meal:' || substr(food_key, 8), unit, amount, use_count, last_used_at
    FROM learned_portions
    WHERE food_key LIKE 'recipe:%';
    DELETE FROM learned_portions WHERE food_key LIKE 'recipe:%';
  `);
}, String.raw`
CREATE INDEX diary_entries_recent ON diary_entries(occurred_at DESC) WHERE draft_state='confirmed';
CREATE INDEX diary_entries_by_day ON diary_entries(date, occurred_at, id);
DROP INDEX IF EXISTS diary_entries_draft_state;
CREATE TABLE diary_daily_totals (date TEXT PRIMARY KEY, totals_json TEXT NOT NULL);
${refreshDays('1')}
CREATE TRIGGER diary_totals_insert AFTER INSERT ON diary_entries WHEN NEW.draft_state='confirmed'
BEGIN ${refreshDays('date=NEW.date')} END;
CREATE TRIGGER diary_totals_delete AFTER DELETE ON diary_entries WHEN OLD.draft_state='confirmed'
BEGIN ${refreshDays('date=OLD.date')} END;
CREATE TRIGGER diary_totals_update AFTER UPDATE ON diary_entries
WHEN NEW.draft_state='confirmed' OR OLD.draft_state='confirmed'
BEGIN ${refreshDays('date IN (OLD.date, NEW.date)')} END;
`];

export async function migrateDatabase(db: SqlDatabase): Promise<void> {
  await db.execAsync('PRAGMA foreign_keys = ON');
  await db.withTransactionAsync(async (tx) => {
    const version = (await tx.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))!.user_version;
    if (version > USER_SCHEMA_VERSION) throw new Error(`Unsupported user database version: ${version}`);
    for (let i = version; i < migrations.length; i++) {
      const step = migrations[i]!;
      if (typeof step === 'string') await tx.execAsync(step);
      else await step(tx);
      await tx.execAsync(`PRAGMA user_version = ${i + 1}`);
    }
  });
}
export const runMigrations = migrateDatabase;
