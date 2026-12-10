import { DatabaseSync } from 'node:sqlite';
import { buildPack } from './builder.ts';
import type { BuildResult } from './builder.ts';
import type { Dataset, FoodInput, PackMetaInput } from './model.ts';

/**
 * Curated short gloss aliases for high-frequency regional dishes so English concept
 * searches ("kidney bean curry", "spinach cottage cheese", "lentil soup", "flatbread")
 * work via standard FTS5 at zero runtime cost.
 */
const DISH_GLOSSES: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/^rajma\b/i, ['kidney bean curry', 'red kidney beans']],
  [/^palak paneer\b/i, ['spinach cottage cheese curry', 'spinach paneer']],
  [/^matar paneer\b/i, ['peas cottage cheese curry']],
  [/^paneer butter masala\b/i, ['cottage cheese butter curry']],
  [/^dal makhani\b/i, ['black lentil curry', 'creamy black lentils']],
  [/^dal tadka\b/i, ['yellow lentil curry', 'tempered lentils']],
  [/^chana masala\b|^chole\b/i, ['chickpea curry', 'spiced chickpeas']],
  [/^baingan bharta\b/i, ['roasted eggplant mash', 'aubergine curry']],
  [/^aloo gobi\b/i, ['potato cauliflower curry']],
  [/^gajar ka halwa\b/i, ['carrot pudding', 'indian carrot dessert']],
  [/^gulab jamun\b/i, ['milk dumplings dessert']],
  [/^kheer\b/i, ['indian rice pudding']],
  [/^khichdi\b/i, ['rice lentil porridge']],
  [/^dosa\b|^masala dosa\b/i, ['south indian rice crepe']],
  [/^idli\b/i, ['steamed rice cake']],
  [/^roti\b|^chapati\b|^phulka\b/i, ['whole wheat flatbread']],
  [/^paratha\b/i, ['layered flatbread']],
  [/^naan\b/i, ['leavened flatbread']],
  [/^raita\b/i, ['spiced yogurt dip']],
  [/^lassi\b/i, ['yogurt drink']],
  [/^chaas\b/i, ['spiced buttermilk drink']],
  [/^poha\b/i, ['flattened rice breakfast']],
  [/^upma\b/i, ['semolina porridge breakfast']],
  [/^sambar\b/i, ['south indian lentil stew']],
  [/^bhindi\b/i, ['okra stir fry', 'ladyfinger']],
  [/^lauki\b/i, ['bottle gourd']],
  [/^karela\b/i, ['bitter gourd']],
  [/^methi\b/i, ['fenugreek']],
  [/^jeera rice\b/i, ['cumin rice']],
];

function glossesForName(name: string): string[] {
  const trimmed = name.trim();
  const out: string[] = [];
  for (const [pattern, glosses] of DISH_GLOSSES) {
    if (pattern.test(trimmed)) out.push(...glosses);
  }
  return out;
}

/** Reads an existing v1 (or v2) pack SQLite file and rebuilds it cleanly as schema v2. */
export async function upgradePackToV2(
  inputPath: string,
  outputPath: string,
  options: { cleanSpamAliases?: boolean; dedupeExactClones?: boolean; addGlosses?: boolean } = {},
): Promise<BuildResult> {
  const db = new DatabaseSync(inputPath, { readOnly: true });
  try {
    const metaRow = db.prepare(
      'SELECT pack_id,name,version,kind,region,license,attribution_text,attribution_url,built_at FROM pack_meta LIMIT 1',
    ).get() as Record<string, unknown> | undefined;
    if (!metaRow) throw new Error(`Missing pack_meta in ${inputPath}`);

    const meta: PackMetaInput = {
      pack_id: String(metaRow.pack_id),
      name: String(metaRow.name),
      version: String(metaRow.version),
      kind: metaRow.kind as PackMetaInput['kind'],
      region: typeof metaRow.region === 'string' ? metaRow.region : null,
      license: String(metaRow.license),
      attribution_text: String(metaRow.attribution_text),
      attribution_url: typeof metaRow.attribution_url === 'string' ? metaRow.attribution_url : null,
    };

    const aliasesByFood = new Map<string, { alias: string; lang: string | null }[]>();
    for (const row of db.prepare('SELECT food_id, alias, lang FROM food_aliases ORDER BY id').iterate() as Iterable<Record<string, unknown>>) {
      if (typeof row.food_id !== 'string' || typeof row.alias !== 'string') continue;
      const list = aliasesByFood.get(row.food_id);
      const entry = { alias: row.alias, lang: typeof row.lang === 'string' ? row.lang : null };
      if (list) list.push(entry);
      else aliasesByFood.set(row.food_id, [entry]);
    }

    const unitsByFood = new Map<string, { label: string; grams: number | null; ml: number | null }[]>();
    for (const row of db.prepare('SELECT food_id, label, grams, ml FROM food_units ORDER BY id').iterate() as Iterable<Record<string, unknown>>) {
      if (typeof row.food_id !== 'string' || typeof row.label !== 'string') continue;
      const list = unitsByFood.get(row.food_id);
      const entry = {
        label: row.label,
        grams: typeof row.grams === 'number' ? row.grams : null,
        ml: typeof row.ml === 'number' ? row.ml : null,
      };
      if (list) list.push(entry);
      else unitsByFood.set(row.food_id, [entry]);
    }

    const barcodesByFood = new Map<string, { raw_code: string; symbology: string }[]>();
    for (const row of db.prepare('SELECT food_id, raw_code, symbology FROM food_barcodes ORDER BY id').iterate() as Iterable<Record<string, unknown>>) {
      if (typeof row.food_id !== 'string' || typeof row.raw_code !== 'string' || typeof row.symbology !== 'string') continue;
      const list = barcodesByFood.get(row.food_id);
      const entry = { raw_code: row.raw_code, symbology: row.symbology };
      if (list) list.push(entry);
      else barcodesByFood.set(row.food_id, [entry]);
    }

    const foods: FoodInput[] = [];
    for (const row of db.prepare('SELECT * FROM foods ORDER BY rowid').iterate() as Iterable<Record<string, unknown>>) {
      const id = String(row.id);
      const name = String(row.name);
      const aliases = [...(aliasesByFood.get(id) ?? [])];
      if (options.addGlosses !== false) {
        const seen = new Set(aliases.map((a) => a.alias.toLowerCase()));
        for (const gloss of glossesForName(name)) {
          if (!seen.has(gloss)) {
            aliases.push({ alias: gloss, lang: 'gloss' });
            seen.add(gloss);
          }
        }
      }
      foods.push({
        id,
        name,
        brand: typeof row.brand === 'string' ? row.brand : null,
        category: typeof row.category === 'string' ? row.category : null,
        prep_state: row.prep_state as FoodInput['prep_state'],
        basis: row.basis as FoodInput['basis'],
        serving_g: typeof row.serving_g === 'number' ? row.serving_g : null,
        serving_ml: typeof row.serving_ml === 'number' ? row.serving_ml : null,
        kcal: Number(row.kcal),
        protein_g: Number(row.protein_g),
        carbs_g: Number(row.carbs_g),
        fat_g: Number(row.fat_g),
        fiber_g: typeof row.fiber_g === 'number' ? row.fiber_g : null,
        sugar_g: typeof row.sugar_g === 'number' ? row.sugar_g : null,
        sat_fat_g: typeof row.sat_fat_g === 'number' ? row.sat_fat_g : null,
        sodium_mg: typeof row.sodium_mg === 'number' ? row.sodium_mg : null,
        calcium_mg: typeof row.calcium_mg === 'number' ? row.calcium_mg : null,
        iron_mg: typeof row.iron_mg === 'number' ? row.iron_mg : null,
        potassium_mg: typeof row.potassium_mg === 'number' ? row.potassium_mg : null,
        quality_score: typeof row.quality_score === 'number' ? row.quality_score : null,
        aliases,
        units: unitsByFood.get(id) ?? [],
        barcodes: barcodesByFood.get(id) ?? [],
      });
    }

    const dataset: Dataset = { meta, foods, warnings: [] };
    const builtAt = typeof metaRow.built_at === 'string' ? metaRow.built_at : new Date().toISOString();
    db.close();
    return await buildPack(dataset, outputPath, {
      overwrite: true,
      builtAt,
      cleanSpamAliases: options.cleanSpamAliases ?? true,
      dedupeExactClones: options.dedupeExactClones ?? false,
    });
  } finally {
    try { db.close(); } catch { /* already closed before atomic rename */ }
  }
}
