import { DatabaseSync } from 'node:sqlite';
import { sha256 } from './http.mjs';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS brands (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  aliases_json TEXT,
  segment TEXT,
  home_city TEXT,
  first_party_status TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  brand_filter TEXT,
  robots_mode TEXT,
  engine TEXT,
  source_count INTEGER DEFAULT 0,
  item_count INTEGER DEFAULT 0,
  nutrition_count INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  brand_id TEXT NOT NULL REFERENCES brands(id),
  url TEXT NOT NULL,
  host TEXT,
  platform TEXT,
  city TEXT,
  outlet TEXT,
  engine TEXT,
  challenge TEXT,
  profile TEXT,
  status TEXT,
  http_status INTEGER,
  fetched_at TEXT,
  content_hash TEXT,
  bytes INTEGER,
  item_count INTEGER DEFAULT 0,
  nutrition_count INTEGER DEFAULT 0,
  error TEXT,
  UNIQUE(run_id, brand_id, url)
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_key TEXT NOT NULL UNIQUE,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  brand_id TEXT NOT NULL REFERENCES brands(id),
  source_id INTEGER REFERENCES sources(id),
  source_url TEXT NOT NULL,
  platform TEXT,
  city TEXT,
  outlet TEXT,
  section TEXT,
  name TEXT NOT NULL,
  description TEXT,
  price REAL,
  serving_description TEXT,
  serving_grams REAL,
  kcal REAL,
  protein_g REAL,
  carbs_g REAL,
  sugar_g REAL,
  added_sugar_g REAL,
  fat_g REAL,
  sat_fat_g REAL,
  trans_fat_g REAL,
  fibre_g REAL,
  sodium_mg REAL,
  cholesterol_mg REAL,
  allergens_json TEXT,
  kcal_source TEXT,
  basis TEXT,
  provenance TEXT,
  confidence TEXT,
  flags_json TEXT,
  raw_text TEXT,
  fetched_at TEXT
);

CREATE INDEX IF NOT EXISTS items_brand_idx ON items(brand_id);
CREATE INDEX IF NOT EXISTS items_kcal_idx ON items(kcal);
CREATE INDEX IF NOT EXISTS items_name_idx ON items(name);
CREATE INDEX IF NOT EXISTS sources_brand_idx ON sources(brand_id);
`;

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  ensureColumn(db, 'runs', 'robots_mode', 'TEXT');
  ensureColumn(db, 'runs', 'engine', 'TEXT');
  ensureColumn(db, 'sources', 'engine', 'TEXT');
  ensureColumn(db, 'sources', 'challenge', 'TEXT');
  ensureColumn(db, 'sources', 'profile', 'TEXT');
  return db;
}

export function startRun(db, brandFilter, { robotsMode = 'respect', engine = 'http' } = {}) {
  const result = db.prepare('INSERT INTO runs (started_at, brand_filter, robots_mode, engine) VALUES (?, ?, ?, ?)')
    .run(new Date().toISOString(), brandFilter, robotsMode, engine);
  return Number(result.lastInsertRowid);
}

export function finishRun(db, runId) {
  db.prepare(`
    UPDATE runs SET
      finished_at = ?,
      source_count = (SELECT COUNT(*) FROM sources WHERE run_id = ?),
      item_count = (SELECT COUNT(*) FROM items WHERE run_id = ?),
      nutrition_count = (SELECT COUNT(*) FROM items WHERE run_id = ? AND kcal IS NOT NULL)
    WHERE id = ?
  `).run(new Date().toISOString(), runId, runId, runId, runId);
}

export function upsertBrand(db, brand) {
  db.prepare(`
    INSERT INTO brands (id, name, aliases_json, segment, home_city, first_party_status, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      aliases_json = excluded.aliases_json,
      segment = excluded.segment,
      home_city = excluded.home_city,
      first_party_status = excluded.first_party_status,
      notes = excluded.notes
  `).run(
    brand.id, brand.name, JSON.stringify(brand.aliases ?? []), brand.segment ?? null,
    brand.homeCity ?? null, brand.firstParty ?? null, brand.notes ?? null,
  );
}

export function insertSource(db, {
  runId, brandId, url, host, platform, city, outlet, engine, challenge, profile,
  response, contentHash, itemCount, nutritionCount,
}) {
  const result = db.prepare(`
    INSERT INTO sources (
      run_id, brand_id, url, host, platform, city, outlet, engine, challenge, profile,
      status, http_status, fetched_at, content_hash, bytes, item_count, nutrition_count, error
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, brand_id, url) DO UPDATE SET
      engine = excluded.engine, challenge = excluded.challenge, profile = excluded.profile,
      status = excluded.status, http_status = excluded.http_status, fetched_at = excluded.fetched_at,
      content_hash = excluded.content_hash, bytes = excluded.bytes, item_count = excluded.item_count,
      nutrition_count = excluded.nutrition_count, error = excluded.error
  `).run(
    runId, brandId, url, host, platform, city, outlet, engine ?? null, challenge ?? null, profile ?? null,
    response.status === 'blocked' ? 'blocked' : response.status === 'error' ? 'error' : String(response.status),
    typeof response.status === 'number' ? response.status : null,
    new Date(response.fetchedAt ?? Date.now()).toISOString(),
    contentHash, response.bytes ?? null, itemCount, nutritionCount, response.error ?? null,
  );
  return Number(result.lastInsertRowid);
}

export function upsertItem(db, { runId, brandId, sourceId, sourceUrl, platform, city, outlet, item, fetchedAt }) {
  const n = item.nutrition ?? {};
  const key = sha256([
    brandId, sourceUrl, item.name, item.description ?? '', item.section ?? '',
  ].join('|'));
  db.prepare(`
    INSERT INTO items (
      item_key, run_id, brand_id, source_id, source_url, platform, city, outlet, section, name, description, price,
      serving_description, serving_grams, kcal, protein_g, carbs_g, sugar_g, added_sugar_g, fat_g, sat_fat_g,
      trans_fat_g, fibre_g, sodium_mg, cholesterol_mg, allergens_json, kcal_source, basis, provenance, confidence,
      flags_json, raw_text, fetched_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(item_key) DO UPDATE SET
      run_id = excluded.run_id,
      source_id = excluded.source_id,
      price = excluded.price,
      serving_description = excluded.serving_description,
      serving_grams = excluded.serving_grams,
      kcal = excluded.kcal,
      protein_g = excluded.protein_g,
      carbs_g = excluded.carbs_g,
      sugar_g = excluded.sugar_g,
      added_sugar_g = excluded.added_sugar_g,
      fat_g = excluded.fat_g,
      sat_fat_g = excluded.sat_fat_g,
      trans_fat_g = excluded.trans_fat_g,
      fibre_g = excluded.fibre_g,
      sodium_mg = excluded.sodium_mg,
      cholesterol_mg = excluded.cholesterol_mg,
      allergens_json = excluded.allergens_json,
      kcal_source = excluded.kcal_source,
      basis = excluded.basis,
      provenance = excluded.provenance,
      confidence = excluded.confidence,
      flags_json = excluded.flags_json,
      raw_text = excluded.raw_text,
      fetched_at = excluded.fetched_at
  `).run(
    key, runId, brandId, sourceId, sourceUrl, platform, city, outlet, item.section, item.name, item.description,
    item.price,
    n.serving_description ?? null, n.serving_grams ?? null, n.kcal ?? null, n.protein_g ?? null,
    n.carbs_g ?? null, n.sugar_g ?? null, n.added_sugar_g ?? null, n.fat_g ?? null, n.sat_fat_g ?? null,
    n.trans_fat_g ?? null, n.fibre_g ?? null, n.sodium_mg ?? null, n.cholesterol_mg ?? null,
    n.allergens ? JSON.stringify(n.allergens) : null, n.kcal_source ?? null, n.basis ?? null,
    'aggregator', item.confidence, JSON.stringify(item.flags ?? []), item.raw_text,
    new Date(fetchedAt ?? Date.now()).toISOString(),
  );
  return key;
}

export function brandSummary(db, runId) {
  return db.prepare(`
    SELECT
      b.id, b.name, b.home_city, b.first_party_status,
      (SELECT COUNT(*) FROM sources s WHERE s.brand_id = b.id AND s.run_id = ?) AS sources,
      (SELECT COUNT(*) FROM sources s WHERE s.brand_id = b.id AND s.run_id = ? AND s.status = '200') AS sources_ok,
      (SELECT COUNT(*) FROM items i WHERE i.brand_id = b.id AND i.run_id = ?) AS items,
      (SELECT COUNT(*) FROM items i WHERE i.brand_id = b.id AND i.run_id = ? AND i.kcal IS NOT NULL) AS nutrition_items,
      (SELECT COUNT(*) FROM items i WHERE i.brand_id = b.id AND i.run_id = ? AND i.kcal IS NOT NULL
        AND i.protein_g IS NOT NULL AND i.carbs_g IS NOT NULL AND i.fat_g IS NOT NULL) AS full_macro_items
    FROM brands b
    ORDER BY nutrition_items DESC, items DESC, b.name
  `).all(runId, runId, runId, runId, runId);
}

export function runItems(db, runId) {
  return db.prepare(`
    SELECT * FROM items WHERE run_id = ? ORDER BY brand_id, section, name
  `).all(runId);
}
