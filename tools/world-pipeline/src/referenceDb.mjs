import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readCsv } from '../../pack-builder/src/index.ts';

export const PACK_NUTRIENTS = [
  'kcal', 'protein_g', 'carbs_g', 'fat_g',
  'fiber_g', 'sugar_g', 'sat_fat_g', 'sodium_mg',
  'calcium_mg', 'iron_mg', 'potassium_mg',
];

// USDA SR Legacy nutrient_id -> canonical field name
const USDA_NUTRIENT_MAP = new Map([
  ['1008', 'kcal'],
  ['1003', 'protein_g'],
  ['1005', 'carbs_g'],
  ['1004', 'fat_g'],
  ['1079', 'fiber_g'],
  ['2000', 'sugar_g'],
  ['1258', 'sat_fat_g'],
  ['1093', 'sodium_mg'],
  ['1087', 'calcium_mg'],
  ['1089', 'iron_mg'],
  ['1092', 'potassium_mg'],
  ['1051', 'water_g'],
  ['1018', 'alcohol_g'],
]);

const IFCT_ZERO_CARB_GROUPS = new Set([
  'Egg and Egg Products',
  'Poultry',
  'Animal Meat',
  'Marine Fish',
  'Marine Shellfish',
  'Marine Mollusks',
  'Fresh Water Fish and Shellfish',
  'Edible Oils and Fats',
]);

const IFCT_ZERO_FIBER_GROUPS = new Set([
  ...IFCT_ZERO_CARB_GROUPS,
  'Milk and Milk Products',
  'Sugars',
  'Miscellaneous Foods',
]);

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Classifies a food profile into broad dietary / culinary food groups
 * for deterministic dietary-conflict and semantic-guard checks.
 */
function inferDietaryTags(name, group, sourceKind) {
  const n = `${name} ${group || ''}`.toLowerCase();
  const tags = new Set();

  const isMeat =
    /\b(?:beef|pork|lamb|veal|mutton|goat|venison|bison|bacon|ham|prosciutto|pancetta|salami|pepperoni|sausage|chorizo|lard|tallow|meat|animal meat|game meat|frankfurter|hot dog|bologna|bratwurst|kielbasa|pastrami|corned beef|ribs|brisket|sirloin|tenderloin)\b/.test(n) &&
    !/\b(?:vegetarian|vegan|meatless|soy|tofu|seitan|mock|imitation|plant|nut|coconut|bean|eggplant|tomato|mushroom)\b/.test(n);

  const isPoultry =
    /\b(?:chicken|turkey|duck|goose|quail|pheasant|poultry|squab)\b/.test(n) &&
    !/\b(?:vegetarian|vegan|meatless|soy|tofu|mock|mushroom|chicken of the woods)\b/.test(n);

  const isSeafood =
    /\b(?:fish|salmon|tuna|cod|tilapia|mackerel|halibut|trout|snapper|haddock|sardine|anchovy|shrimp|prawn|crab|lobster|clam|mussel|oyster|scallop|squid|calamari|octopus|seafood|mollusk|crustacean|finfish|marine fish|fresh water fish|fish sauce|oyster sauce|worcestershire)\b/.test(n) &&
    !/\b(?:vegetarian|vegan|imitation|seaweed|kelp)\b/.test(n);

  const isDairy =
    /\b(?:milk|cheese|butter|ghee|cream|yogurt|yoghurt|curd|paneer|khoya|khoa|buttermilk|whey|casein|kefir|sour cream|ricotta|mozzarella|cheddar|parmesan|feta|provolone|gouda|brie|mascarpone|condensed milk|evaporated milk|half and half|ice cream|milk and milk products)\b/.test(n) &&
    !/\b(?:coconut milk|coconut cream|almond milk|soy milk|soymilk|oat milk|rice milk|peanut butter|almond butter|cashew butter|apple butter|cocoa butter|shea butter|butter beans|butternut|vegan|dairy-free|nondairy|margarine)\b/.test(n);

  const isEgg =
    /\b(?:egg|eggs|egg yolk|egg white|mayonnaise|egg and egg products)\b/.test(n) &&
    !/\b(?:eggplant|eggless|vegan|substitute|noodle)\b/.test(n);

  const isHoney = /\bhoney\b/.test(n) && !/\bhoneydew|honeysuckle\b/.test(n);
  const isGelatin = /\bgelatin|gelatine\b/.test(n);
  const isAnimalBroth = /\b(?:chicken broth|chicken stock|beef broth|beef stock|pork broth|bone broth|fish stock|clam juice|chicken bouillon|beef bouillon)\b/.test(n);

  if (isMeat) tags.add('meat');
  if (isPoultry) tags.add('poultry');
  if (isSeafood) tags.add('seafood');
  if (isAnimalBroth) tags.add('animal_broth');
  if (isDairy) tags.add('dairy');
  if (isEgg) tags.add('egg');
  if (isHoney) tags.add('honey');
  if (isGelatin) tags.add('gelatin');
  return [...tags];
}

function cleanPortionLabel(amount, modifier, unitName) {
  const amt = numOrNull(amount);
  const amtStr = amt !== null ? (Number.isInteger(amt) ? String(amt) : String(+amt.toFixed(2))) : '';
  const unit = unitName && unitName !== 'undetermined' ? unitName : '';
  const mod = (modifier || '').trim();
  const parts = [amtStr, unit, mod].filter(Boolean);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Loads all USDA SR Legacy (7,793) and IFCT 2017 (542) profiles with:
 * - all 11 pack nutrients
 * - water_g and alcohol_g (for physics-accurate cooked weight & Atwater validation)
 * - full official USDA household portion weights
 * - dietary tags
 * - in-memory SQLite FTS5 search index
 */
export async function loadReferenceDb({ usdaDir, ifctCsv }) {
  const resolvedUsda = resolve(usdaDir);
  const resolvedIfct = resolve(ifctCsv);
  const profiles = new Map();

  // 1. Load USDA SR Legacy food categories, measure units, portions, nutrients, and foods
  const categories = new Map();
  for await (const row of readCsv(join(resolvedUsda, 'food_category.csv'), ['id', 'description'])) {
    categories.set(row.id.trim(), row.description.trim());
  }

  const measureUnits = new Map();
  for await (const row of readCsv(join(resolvedUsda, 'measure_unit.csv'), ['id', 'name'])) {
    measureUnits.set(row.id.trim(), row.name.trim());
  }

  const portionsByFdc = new Map();
  for await (const row of readCsv(join(resolvedUsda, 'food_portion.csv'), ['fdc_id', 'amount', 'measure_unit_id', 'modifier', 'gram_weight'])) {
    const fdcId = row.fdc_id.trim();
    const grams = numOrNull(row.gram_weight);
    if (!fdcId || !(grams > 0)) continue;
    const label = cleanPortionLabel(row.amount, row.modifier, measureUnits.get(row.measure_unit_id.trim()));
    if (!label) continue;
    let arr = portionsByFdc.get(fdcId);
    if (!arr) { arr = []; portionsByFdc.set(fdcId, arr); }
    arr.push({ label, grams: +grams.toFixed(1) });
  }

  const rawUsdaFoods = new Map();
  for await (const row of readCsv(join(resolvedUsda, 'food.csv'), ['fdc_id', 'description', 'food_category_id'])) {
    const fdcId = row.fdc_id.trim();
    const name = row.description.trim();
    if (!fdcId || !name) continue;
    rawUsdaFoods.set(fdcId, {
      id: `fdc:${fdcId}`,
      name,
      group: categories.get(row.food_category_id.trim()) || '',
      sourceKind: 'usda',
      aliases: [],
      values: Object.fromEntries([...PACK_NUTRIENTS, 'water_g', 'alcohol_g'].map(k => [k, null])),
      portions: portionsByFdc.get(fdcId) || [],
    });
  }

  for await (const row of readCsv(join(resolvedUsda, 'food_nutrient.csv'), ['fdc_id', 'nutrient_id', 'amount'])) {
    const field = USDA_NUTRIENT_MAP.get(row.nutrient_id.trim());
    if (!field) continue;
    const food = rawUsdaFoods.get(row.fdc_id.trim());
    if (!food) continue;
    const val = numOrNull(row.amount);
    if (val !== null) food.values[field] = val;
  }

  for (const food of rawUsdaFoods.values()) {
    const v = food.values;
    if (v.kcal === null || v.protein_g === null || v.carbs_g === null || v.fat_g === null) continue;
    // Complete deterministic biological zeros only when macronutrient is strictly 0
    if (v.carbs_g === 0) {
      if (v.fiber_g === null) v.fiber_g = 0;
      if (v.sugar_g === null) v.sugar_g = 0;
    }
    if (v.fat_g === 0 && v.sat_fat_g === null) v.sat_fat_g = 0;
    if (v.alcohol_g === null) v.alcohol_g = 0;
    // Estimate water_g conservatively only if missing (100 - P - C - F - alcohol, clamped >= 0)
    if (v.water_g === null) {
      v.water_g = Math.max(0, 100 - v.protein_g - v.carbs_g - v.fat_g - v.alcohol_g);
    }
    food.dietaryTags = inferDietaryTags(food.name, food.group, 'usda');
    profiles.set(food.id, food);
  }

  // 2. Load IFCT 2017 (all 542 Indian foods with water, fsugar, biological zeros, and audited fixes)
  const ifctCols = [
    'code', 'name', 'lang', 'grup', 'water',
    'enerc', 'protcnt', 'choavldf', 'fibtg', 'fatce', 'fsugar', 'fasat',
    'na', 'ca', 'fe', 'k',
  ];
  for await (const row of readCsv(resolvedIfct, ifctCols)) {
    const code = row.code.trim();
    const name = row.name.trim();
    const group = (row.grup || '').trim();
    if (!code || !name) continue;

    const zeroCarb = IFCT_ZERO_CARB_GROUPS.has(group);
    const zeroFiber = IFCT_ZERO_FIBER_GROUPS.has(group);

    const prot = numOrNull(row.protcnt) ?? 0;
    const fat = numOrNull(row.fatce) ?? 0;
    const availCarb = zeroCarb ? 0 : (numOrNull(row.choavldf) ?? 0);
    const fiber = zeroFiber ? 0 : (numOrNull(row.fibtg) ?? 0);
    const carbs = availCarb + fiber;
    const fsugar = zeroCarb ? 0 : numOrNull(row.fsugar);
    const satFat = fat === 0 ? 0 : numOrNull(row.fasat);
    const water = numOrNull(row.water) ?? Math.max(0, 100 - prot - carbs - fat);
    const na = numOrNull(row.na);
    const ca = numOrNull(row.ca);
    const fe = numOrNull(row.fe);
    const k = numOrNull(row.k);

    let kcal = numOrNull(row.enerc);
    kcal = kcal !== null ? kcal / 4.184 : null;

    // Fix audited IFCT CSV transcription anomalies:
    // T001-T014 oils/ghee have enerc=0 despite fatce=100; N001 chicken leg has 2x enerc
    if (group === 'Edible Oils and Fats' && fat >= 95 && (!kcal || kcal < 100)) {
      kcal = code === 'T013' ? 876 : 884;
    }
    if (code === 'N001' && kcal > 300) {
      kcal = prot * 4 + fat * 9;
    }
    if (kcal === null || kcal === 0) {
      const atw = prot * 4 + availCarb * 4 + fiber * 2 + fat * 9;
      if (atw > 0) kcal = atw;
    }

    const aliases = (row.lang || '')
      .split(';')
      .map(part => part.trim().replace(/^\p{L}+\.\s*/u, '').replace(/\.$/, ''))
      .filter(Boolean);

    const id = `ifct:${code}`;
    const values = {
      kcal: kcal ?? 0,
      protein_g: prot,
      carbs_g: carbs,
      fat_g: fat,
      fiber_g: fiber,
      sugar_g: fsugar ?? (carbs === 0 ? 0 : null),
      sat_fat_g: satFat,
      sodium_mg: na !== null ? na * 1000 : (group === 'Edible Oils and Fats' ? 0 : null),
      calcium_mg: ca !== null ? ca * 1000 : (group === 'Edible Oils and Fats' ? 0 : null),
      iron_mg: fe !== null ? fe * 1000 : (group === 'Edible Oils and Fats' ? 0 : null),
      potassium_mg: k !== null ? k * 1000 : (group === 'Edible Oils and Fats' ? 0 : null),
      water_g: water,
      alcohol_g: 0,
    };

    profiles.set(id, {
      id,
      name,
      group,
      sourceKind: 'ifct',
      aliases,
      values,
      portions: [],
      dietaryTags: inferDietaryTags(name, group, 'ifct'),
    });
  }

  // 3. Build in-memory SQLite FTS5 search index for sub-millisecond tool queries
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE ref_foods (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      food_group TEXT,
      source_kind TEXT NOT NULL,
      kcal REAL NOT NULL,
      is_penalty INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE ref_fts USING fts5(
      id UNINDEXED,
      name,
      aliases,
      food_group,
      tokenize='unicode61 remove_diacritics 2'
    );
  `);

  const insertMeta = db.prepare('INSERT INTO ref_foods VALUES (?, ?, ?, ?, ?, ?)');
  const insertFts = db.prepare('INSERT INTO ref_fts VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const p of profiles.values()) {
    const isPenalty = /^(?:Babyfood,|Fast foods,|Restaurant,|McDONALD|BURGER KING|WENDY|TACO BELL|KFC|PIZZA HUT|DOMINO|SUBWAY|DENNY|APPLEBEE|OLIVE GARDEN|CRACKER BARREL|POPEYES|LITTLE CAESARS|PAPA JOHN|CARRABA|T\.G\.I\.)/i.test(p.name) ? 1 : 0;
    insertMeta.run(p.id, p.name, p.group, p.sourceKind, p.values.kcal, isPenalty);
    insertFts.run(p.id, p.name, p.aliases.join(' '), p.group);
  }
  db.exec('COMMIT');

  const ftsStmt = db.prepare(`
    SELECT m.id, m.is_penalty, m.source_kind, bm25(ref_fts, 1.0, 0.7, 0.25) AS rank
    FROM ref_fts
    JOIN ref_foods m ON m.id = ref_fts.id
    WHERE ref_fts MATCH ?
    ORDER BY (m.is_penalty * 8.0 + rank) ASC
    LIMIT ?
  `);

  function tokenizeQuery(q) {
    return String(q || '')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(t => t.length >= 2);
  }

  function searchFoods(query, limit = 8, preferIfct = false) {
    const tokens = tokenizeQuery(query);
    if (!tokens.length) return [];

    const wantBranded = /\b(?:babyfood|mcdonald|kfc|pizza hut|domino|taco bell|wendy|subway|campbell|kraft|pillsbury|velveeta|spam|oreo|nutella|bisquick)\b/i.test(query);

    // Try strict AND query first; if too few results, broaden with OR
    const andExpr = tokens.map(t => `"${t}"*`).join(' AND ');
    let rows = [];
    try { rows = ftsStmt.all(andExpr, limit * 3); } catch {}
    if (rows.length < limit && tokens.length > 1) {
      const orExpr = tokens.map(t => `"${t}"*`).join(' OR ');
      try {
        const seen = new Set(rows.map(r => r.id));
        for (const r of ftsStmt.all(orExpr, limit * 4)) {
          if (!seen.has(r.id)) { seen.add(r.id); rows.push(r); }
        }
      } catch {}
    }

    // Light post-scoring: prefer concise canonical USDA/IFCT items unless branded explicitly requested
    const scored = rows.map(r => {
      const p = profiles.get(r.id);
      let score = -r.rank; // higher is better
      if (!wantBranded && r.is_penalty) score -= 12;
      if (preferIfct && r.source_kind === 'ifct') score += 1.5;
      if (p.portions.length > 0) score += 0.4;
      // Exact token overlap bonus
      const nameL = p.name.toLowerCase();
      let exactHits = 0;
      for (const t of tokens) if (nameL.includes(t)) exactHits++;
      score += (exactHits / tokens.length) * 3.0;
      score -= Math.min(2.0, p.name.length / 80);
      return { p, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(x => x.p);
  }

  function formatCandidate(p) {
    const v = p.values;
    const portions = p.portions.slice(0, 6).map(u => `${u.label}=${u.grams}g`).join('; ');
    return {
      id: p.id,
      name: p.name,
      group: p.group,
      kcal: Math.round(v.kcal),
      P: +v.protein_g.toFixed(1),
      C: +v.carbs_g.toFixed(1),
      F: +v.fat_g.toFixed(1),
      water: Math.round(v.water_g ?? 0),
      ...(portions ? { portions } : {}),
    };
  }

  return {
    profiles,
    getFood: id => profiles.get(id) || null,
    searchFoods,
    formatCandidate,
    close: () => db.close(),
  };
}
