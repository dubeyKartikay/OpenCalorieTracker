import { DatabaseSync } from 'node:sqlite';
import { existsSync, linkSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FOOD_COLUMNS, foodSchema, metaSchema, OPTIONAL_NUTRIENTS } from './model.ts';
import type { Dataset, Food } from './model.ts';
import { FTS_RANK_EXPRESSION, SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts';
import { normalizeGtin14 } from './barcode.ts';
import { validatePack } from './validator.ts';
import type { ValidationReport } from './validator.ts';
import {
  computeSearchPriority,
  computeServingKcal,
  extractLatinVocabTokens,
  hinglishPhoneticKey,
  isSpamAlias,
  normalizeBrandNameKey,
  normalizeExactKey,
} from './vocab.ts';

export interface BuildOptions {
  overwrite?: boolean;
  builtAt?: string;
  cleanSpamAliases?: boolean;
  /** Opt-in only: deduplicates only strictly identical foods (all nutrients, units, and barcodes). */
  dedupeExactClones?: boolean;
}
export interface BuildResult { output: string; report: ValidationReport; warnings: string[] }

function exactCloneKey(food: Food): string {
  const name = normalizeExactKey(food.name);
  const brand = food.brand ? normalizeExactKey(food.brand) : '';
  const units = [...food.units]
    .map((u): [string, number | null, number | null] => [u.label, u.grams, u.ml])
    .sort((a, b) => a[0].localeCompare(b[0]) || (a[1] ?? -1) - (b[1] ?? -1) || (a[2] ?? -1) - (b[2] ?? -1));
  const barcodes = [...food.barcodes]
    .map((b): [string, string] => [b.symbology, normalizeGtin14(b.raw_code, b.symbology) ?? b.raw_code])
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return JSON.stringify([
    name,
    brand,
    food.category,
    food.basis,
    food.prep_state,
    food.serving_g,
    food.serving_ml,
    food.kcal,
    food.protein_g,
    food.carbs_g,
    food.fat_g,
    OPTIONAL_NUTRIENTS.map((k) => food[k]),
    units,
    barcodes,
  ]);
}

/** Build off to the side, validate, then publish atomically. Never leave a partial output. */
export async function buildPack(dataset: Dataset, output: string, options: BuildOptions = {}): Promise<BuildResult> {
  const destination = resolve(output);
  if (!destination.endsWith('.octpack.sqlite')) throw new Error('Output must end in .octpack.sqlite');
  if (!options.overwrite && existsSync(destination)) throw new Error(`Output already exists: ${destination} (use --force)`);
  const meta = metaSchema.parse(dataset.meta);
  const builtAt = options.builtAt ?? new Date().toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(builtAt) || !Number.isFinite(Date.parse(builtAt))) throw new Error('builtAt must be an ISO date-time');
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const buildWarnings: string[] = [];
  let db: DatabaseSync | undefined;
  try {
    interface PreparedFood {
      food: Food;
      servingKcal: number;
      searchPriority: number;
      nameNorm: string;
      brandNameNorm: string;
      aliases: Food['aliases'];
    }
    const prepared: PreparedFood[] = [];
    const seenClones = new Map<string, PreparedFood>();
    let droppedSpamAliases = 0;
    let droppedClones = 0;

    for await (const input of dataset.foods) {
      const food = foodSchema.parse(input);
      const aliases = options.cleanSpamAliases
        ? food.aliases.filter((entry) => {
            if (isSpamAlias(entry.alias)) {
              droppedSpamAliases++;
              return false;
            }
            return true;
          })
        : food.aliases;
      const item: PreparedFood = {
        food,
        servingKcal: computeServingKcal(food),
        searchPriority: computeSearchPriority(food),
        nameNorm: normalizeExactKey(food.name),
        brandNameNorm: normalizeBrandNameKey(food.brand, food.name),
        aliases,
      };
      if (options.dedupeExactClones) {
        const key = exactCloneKey(food);
        const existing = seenClones.get(key);
        if (existing) {
          droppedClones++;
          const existingAliasSet = new Set(existing.aliases.map((a) => a.alias.toLowerCase()));
          for (const alias of aliases) {
            if (!existingAliasSet.has(alias.alias.toLowerCase())) {
              existing.aliases.push(alias);
              existingAliasSet.add(alias.alias.toLowerCase());
            }
          }
          continue;
        }
        seenClones.set(key, item);
      }
      prepared.push(item);
    }

    if (prepared.length === 0) throw new Error('Refusing to build an empty food pack');
    if (droppedSpamAliases > 0) buildWarnings.push(`Filtered ${droppedSpamAliases} noisy scraped aliases`);
    if (droppedClones > 0) buildWarnings.push(`Deduplicated ${droppedClones} strictly identical food clones`);

    // Popularity-ordered insert so rowid order aligns with search_priority DESC, brevity ASC.
    prepared.sort((a, b) =>
      b.searchPriority - a.searchPriority ||
      a.food.name.length - b.food.name.length ||
      a.food.id.localeCompare(b.food.id),
    );

    db = new DatabaseSync(temporary);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE;');
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}; BEGIN IMMEDIATE;`);

    const insertCols = [...FOOD_COLUMNS, 'serving_kcal', 'search_priority', 'name_norm', 'brand_name_norm'];
    const foodInsert = db.prepare(`INSERT INTO foods (${insertCols.join(',')}) VALUES (${insertCols.map(() => '?').join(',')})`);
    const aliasInsert = db.prepare('INSERT INTO food_aliases(food_id,alias,lang,alias_norm) VALUES(?,?,?,?)');
    const unitInsert = db.prepare('INSERT INTO food_units(food_id,label,grams,ml) VALUES(?,?,?,?)');
    const barcodeInsert = db.prepare('INSERT INTO food_barcodes(raw_code,symbology,gtin14,food_id) VALUES(?,?,?,?)');
    const ftsInsert = db.prepare('INSERT INTO foods_fts(food_id,name,brand,category,aliases) VALUES(?,?,?,?,?)');
    const vocabInsert = db.prepare('INSERT INTO foods_vocab(term,doc_count,phonetic) VALUES(?,?,?)');

    const vocabCounts = new Map<string, number>();

    for (const { food, servingKcal, searchPriority, nameNorm, brandNameNorm, aliases } of prepared) {
      foodInsert.run(...FOOD_COLUMNS.map((key) => food[key]), servingKcal, searchPriority, nameNorm, brandNameNorm);
      for (const alias of aliases) aliasInsert.run(food.id, alias.alias, alias.lang, normalizeExactKey(alias.alias));
      for (const unit of food.units) unitInsert.run(food.id, unit.label, unit.grams, unit.ml);
      for (const barcode of food.barcodes) {
        barcodeInsert.run(barcode.raw_code, barcode.symbology, normalizeGtin14(barcode.raw_code, barcode.symbology), food.id);
      }
      ftsInsert.run(food.id, food.name, food.brand, food.category, aliases.map((value) => value.alias).join(' '));

      const docTerms = new Set<string>(extractLatinVocabTokens(food.brand ? `${food.name} ${food.brand}` : food.name));
      for (const term of docTerms) {
        vocabCounts.set(term, (vocabCounts.get(term) ?? 0) + 1);
      }
    }

    const sortedVocab = [...vocabCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [term, docCount] of sortedVocab) {
      vocabInsert.run(term, docCount, hinglishPhoneticKey(term));
    }

    db.prepare('INSERT INTO pack_meta VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      meta.pack_id, meta.name, meta.version, meta.kind, meta.region, meta.license,
      meta.attribution_text, meta.attribution_url, SCHEMA_VERSION, builtAt, prepared.length,
    );
    db.exec(`INSERT INTO foods_fts(foods_fts, rank) VALUES('rank', '${FTS_RANK_EXPRESSION}');`);
    db.exec("INSERT INTO foods_fts(foods_fts) VALUES('optimize'); COMMIT; PRAGMA journal_mode=DELETE; ANALYZE; VACUUM;");
    db.close(); db = undefined;
    const report = validatePack(temporary);
    if (!report.valid) throw new Error(`Built pack failed validation: ${report.errors.join('; ')}`);
    if (options.overwrite) renameSync(temporary, destination);
    else { linkSync(temporary, destination); rmSync(temporary); }
    return { output: destination, report, warnings: [...dataset.warnings, ...buildWarnings] };
  } finally {
    db?.close();
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(temporary + suffix, { force: true });
  }
}
