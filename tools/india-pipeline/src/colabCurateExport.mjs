import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createGzip } from 'node:zlib';
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { parseRecipeDbDetails } from './sources.mjs';

const TRUSTED_SITES = new Map([
  ['clearcals', 24],
  ['vegrecipesofindia', 22],
  ['archanaskitchen', 21],
  ['hebbarskitchen', 21],
  ['TarlaDalal_Dataset', 20],
  ['tarladalal', 20],
  ['pachakam', 19],
  ['rakskitchen', 19],
  ['sharmispassions', 19],
  ['yummytummyaarthi', 18],
  ['sanjeevkapoor', 18],
  ['ndtvfood', 17],
  ['timesofindia', 16],
  ['awesomecuisine', 16],
  ['simpleindianrecipes', 16],
  ['indianhealthyrecipes', 22],
  ['dassanasvegrecipes', 22],
  ['cookwithmanali', 20],
  ['ministryofcurry', 19],
  ['pipingpotcurry', 19],
  ['whiskaffair', 19],
  ['myfoodstory', 18],
  ['padhuskitchen', 18],
  ['subbuskitchen', 18],
  ['sailusfood', 18],
  ['madhurasrecipe', 18],
  ['bong_eats', 20],
  ['bongeats', 20],
  ['chakali', 17],
  ['nishamadhulika', 18],
  ['jeyashriskitchen', 18],
  ['slurrp', 16],
  ['recipeingujarati', 17],
  ['sinamontales', 16],
  ['saffrontrail', 16],
  ['cookpad', 14],
  ['plattershare', 14],
  ['veganricha', 15],
  ['thebigsweettooth', 14],
  ['ranveerbrar', 15],
  ['indori', 12],
  ['recipedb', 15],
]);

const LOW_PRIORITY_SITES = new Set([
  'thehappyfoodie',
  '3a2m_indian',
  'foodcom',
  'allrecipes',
]);

const QTY_RE = /(?:^|[\s,(])(?:\d+(?:\.\d+|\/\d+)?|[¼½¾⅓⅔⅛⅜⅝⅞])/u;
const GRAM_ML_RE = /\b\d+(?:\.\d+)?\s*(?:g|gm|gms|gram|grams|kg|ml|milliliter|millilitre|litre|liter|l)\b/i;

// Calorie-material ingredients whose quantity materially drives dish energy/macros
const CALORIC_ING_RE = /\b(?:oil|ghee|butter|margarine|cream|malai|milk|curd|yogurt|dahi|paneer|cheese|khoya|mawa|tofu|chicken|mutton|lamb|goat|fish|prawn|shrimp|egg|eggs|beef|pork|rice|basmati|poha|aval|rava|sooji|suji|semolina|flour|atta|maida|besan|ragi|jowar|bajra|oats|quinoa|millet|noodles|pasta|bread|pav|roti|vermicelli|sevai|sabudana|sago|dal|daal|lentil|moong|urad|toor|masoor|chana|chole|rajma|chickpea|bean|beans|peas|matar|potato|aloo|sweet\s*potato|banana|plantain|mango|sugar|jaggery|gur|honey|dates|coconut|peanut|groundnut|cashew|kaju|almond|badam|pistachio|pista|walnut|sesame|til|chocolate|cocoa|mayo|mayonnaise|soya|soybean)\b/i;

// Non-caloric / trace seasoning items where "to taste" or "pinch" is normal
const TRACE_ONLY_RE = /\b(?:salt|water|ice|turmeric|haldi|chilli\s*powder|chili\s*powder|red\s*chilli|green\s*chilli|pepper|cumin|jeera|mustard\s*seeds?|curry\s*leaves|coriander\s*leaves|cilantro|mint|pudina|hing|asafoetida|bay\s*leaf|cloves?|cardamom|cinnamon|garam\s*masala|chaat\s*masala|amchur|kasuri\s*methi|baking\s*soda|baking\s*powder|food\s*color|saffron|kesar|vanilla\s*essence|vinegar|lemon\s*juice|lime\s*juice)\b/i;

const UNIT_RE = /\b(?:cups?|tbsps?|tsps?|tablespoons?|teaspoons?|grams?|gms?|gm|g|kg|kgs|ml|milliliters?|millilitres?|liters?|litres?|oz|ounces?|lbs?|pounds?|pinch(?:es)?|dash(?:es)?|cloves?|pieces?|pcs?|slices?|bunches?|sprigs?|stalks?|handfuls?|medium|small|large|inch(?:es)?|nos?\.?|numbers?|packets?|cans?|tins?|bottles?|jars?|drops?|scoops?|fistfuls?|katoris?|bowls?|glasses?|as\s+needed|to\s+taste|for\s+frying|for\s+garnish|for\s+tempering|optional|fresh|dried|dry|chopped|finely|roughly|thinly|thickly|sliced|diced|grated|minced|crushed|mashed|boiled|cooked|raw|roasted|toasted|soaked|peeled|deseeded|seeded|washed|cleaned|drained|slit|halved|quartered|cubed|shredded|blanched|melted|softened|warm|hot|cold|chilled|lukewarm|room\s+temperature|whole|ground|powdered|powder|paste|puree|juice|extract|leaves|leaf|seeds|seed|pods|sticks|florets|cubes|chunks|strips|rings|wedges|halves|of)\b/gi;

const COMMON_PANTRY = new Set([
  'salt', 'water', 'oil', 'vegetable oil', 'cooking oil', 'sunflower oil', 'refined oil',
  'turmeric', 'haldi', 'red chilli', 'red chili', 'chilli', 'chili', 'green chilli', 'green chili',
  'ginger', 'garlic', 'ginger garlic', 'coriander', 'cilantro', 'dhania', 'cumin', 'jeera',
  'mustard', 'rai', 'curry', 'garam masala', 'pepper', 'black pepper', 'hing', 'asafoetida',
  'sugar', 'lemon', 'lime', 'bay', 'cinnamon', 'cardamom', 'clove', 'cloves', 'fennel',
  'fenugreek', 'methi', 'ajwain', 'carom', 'kashmiri', 'paprika', 'vinegar', 'baking soda',
  'baking powder', 'ice', 'ghee', 'butter', 'onion', 'onions', 'tomato', 'tomatoes',
]);

const SEO_PREFIX_RE = /^(?:(?:easy|quick|simple|best|perfect|authentic|traditional|homemade|home\s+made|delicious|yummy|tasty|healthy|classic|ultimate|super|instant|5\s*minute|10\s*minute|15\s*minute|20\s*minute|30\s*minute|restaurant\s+style|dhaba\s+style|hotel\s+style|street\s+style|street\s+food)\s+)+/i;
const SEO_SUFFIX_RE = /\s*(?:\||–|—|::)\s*.*$/;
const TRAILING_RECIPE_RE = /\s*\b(?:recipes?|in\s+(?:hindi|tamil|telugu|kannada|malayalam|marathi|bengali|gujarati|english)|how\s+to\s+make\b.*|step\s+by\s+step\b.*|with\s+step\s+by\s+step\b.*|video\b.*|at\s+home\b.*)$/gi;

function isMostlyLatin(text) {
  if (!text) return false;
  const letters = text.match(/\p{L}/gu);
  if (!letters || letters.length === 0) return false;
  const latin = text.match(/[A-Za-z\u00C0-\u024F]/g)?.length ?? 0;
  return latin / letters.length >= 0.7;
}

function cleanTitleForEmbed(raw) {
  let t = String(raw || '').normalize('NFKC').trim();
  t = t.replace(SEO_SUFFIX_RE, '').trim();
  t = t.replace(/\s+-\s+(?:[^-]{2,40}(?:kitchen|recipes?|food|blog|cooking|suvai|rasoi|pakwan|dalal|kapoor|brar|cals|times|ndtv).*)$/i, '').trim();
  for (let i = 0; i < 3; i++) {
    const next = t.replace(TRAILING_RECIPE_RE, '').trim();
    if (next === t) break;
    t = next;
  }
  t = t.replace(SEO_PREFIX_RE, '').trim();
  t = t.replace(/\s+/g, ' ').replace(/^[\s\-:,/]+|[\s\-:,/]+$/g, '').trim();
  return t || String(raw || '').trim();
}

// Keep parenthetical text inside norm_key so "Dosa (Ragi)" and "Dosa (Rava)" NEVER collapse in exact pre-grouping!
function normalizeTitleKey(text) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCoreIngredient(line) {
  let s = String(line || '').normalize('NFKC').toLowerCase();
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s.replace(/[\d¼½¾⅓⅔⅛⅜⅝⅞]+(?:\s*[./-]\s*[\d¼½¾⅓⅔⅛⅜⅝⅞]+)?/gu, ' ');
  s = s.replace(UNIT_RE, ' ');
  s = s.replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = s.split(' ').filter(w => w.length >= 2);
  if (!words.length) return '';
  return words.slice(0, 3).join(' ');
}

function parseIndicIngredients(serialized) {
  if (!serialized) return [];
  try {
    const arr = JSON.parse(serialized);
    if (!Array.isArray(arr)) return [];
    return arr.map(x => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  } catch {
    return [];
  }
}

// Cooking-medium lines like "oil for deep frying", "oil for frying", "ghee for roasting", or bare "oil" / "ghee"
// are standard in Indian recipes (oil uptake is modeled from dish weight & cooking method, not kadhai volume).
const COOKING_MEDIUM_RE = /^\s*(?:(?:cooking|vegetable|sunflower|refined|groundnut|peanut|sesame|mustard|coconut|olive)\s+)?(?:oil|ghee)\b(?:\s*(?:,|\/|-)?\s*(?:for\s+(?:deep\s+|shallow\s+|pan\s+)?fry(?:ing)?|for\s+roast(?:ing)?|for\s+greasing|for\s+brushing|for\s+tawa|for\s+drizzle|for\s+drizzling|for\s+tempering|for\s+tadka|to\s+fry|to\s+roast|as\s+needed|as\s+required))?\s*$/i;

function analyzeIngredientQuantities(ingredients) {
  const ingCount = ingredients.length;
  let qtyHits = 0;
  let caloricTotal = 0;
  let caloricQuantified = 0;
  let unquantifiedCookingMedium = false;
  const unquantifiedMains = [];

  for (const line of ingredients) {
    const hasQty = QTY_RE.test(line);
    if (hasQty) qtyHits++;
    if (!hasQty && COOKING_MEDIUM_RE.test(line)) {
      unquantifiedCookingMedium = true;
      continue;
    }
    const isCaloric = CALORIC_ING_RE.test(line);
    if (isCaloric) {
      caloricTotal++;
      if (hasQty) {
        caloricQuantified++;
      } else if (unquantifiedMains.length < 5) {
        unquantifiedMains.push(line.slice(0, 45));
      }
    }
  }

  return {
    qtyRatio: ingCount ? Number((qtyHits / ingCount).toFixed(3)) : 0,
    caloricTotal,
    caloricQtyRatio: caloricTotal ? Number((caloricQuantified / caloricTotal).toFixed(3)) : (ingCount ? Number((qtyHits / ingCount).toFixed(3)) : 0),
    unquantifiedCookingMedium,
    unquantifiedMains,
  };
}

function computeQualityScore(rec) {
  let score = 0;
  if (rec.is_latin) score += 40;
  if (rec.ingredient_count >= 3 && rec.ingredient_count <= 35) score += 15;
  else if (rec.ingredient_count >= 2) score += 8;
  score += Math.round(rec.qty_ratio * 22);
  score += Math.round(rec.caloric_qty_ratio * 16);
  if (rec.has_gram_ml) score += 10;
  if (rec.servings && rec.servings > 0 && rec.servings <= 24) score += 20;
  if (rec.step_count && rec.step_count >= 2) score += 10;
  if (rec.has_real_url) score += 8;
  if (rec.site === 'recipedb' && rec.ingredient_count === 0) score -= 25;
  const siteBonus = TRUSTED_SITES.get(rec.site) ?? 8;
  score += siteBonus;
  if (LOW_PRIORITY_SITES.has(rec.site)) score -= 20;
  if (rec.badlist_any) score -= 12;
  if (rec.rating_count >= 5) score += 4;
  return score;
}

function finitePos(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : null;
}

async function main() {
  const root = resolve(process.cwd());
  const outPath = resolve(root, 'dist/curated/corpus.jsonl.gz');
  await mkdir(dirname(outPath), { recursive: true });

  const rdbCacheDir = resolve(root, 'dist/.cache/recipedb');
  const rdbDetails = new Map();
  try {
    const files = await readdir(rdbCacheDir);
    for (const f of files) {
      if (!f.endsWith('.html')) continue;
      const id = f.slice(0, -5);
      try {
        const html = await readFile(join(rdbCacheDir, f), 'utf8');
        const parsed = parseRecipeDbDetails(html);
        if (parsed.lines?.length) rdbDetails.set(id, parsed);
      } catch {}
    }
  } catch {}
  console.log(`Loaded ${rdbDetails.size} cached RecipeDB HTML details.`);

  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(outPath);
  gzip.pipe(out);

  const writeRecord = async (obj) => {
    const line = JSON.stringify(obj) + '\n';
    if (!gzip.write(line)) {
      await new Promise(resolveDrain => gzip.once('drain', resolveDrain));
    }
  };

  let indicCount = 0;
  let rdbCount = 0;
  let latinCount = 0;
  let nutritionReadyCount = 0;

  const parquetPath = resolve(root, 'dist/sources/recipes.parquet');
  const file = await asyncBufferFromFile(parquetPath);
  const meta = await parquetMetadataAsync(file);
  const columns = [
    'recipe_id', 'RecipeName', 'URL', 'SourceSite', 'Lang_base',
    'Servings', 'Servings_num', 'PrepTimeMins', 'CookTimeMins', 'StepCount',
    'RatingAverage', 'RatingCount', 'Diet_pre_r6',
    'IngredientsList', 'has_real_url', 'is_recipe', 'title_is_placeholder',
    'badlist_hard', 'badlist_any',
  ];

  let rowStart = 0;
  for (const group of meta.row_groups) {
    const rowEnd = rowStart + Number(group.num_rows);
    const rows = await parquetReadObjects({ file, metadata: meta, columns, rowStart, rowEnd });
    for (const r of rows) {
      if (r.is_recipe !== true || r.title_is_placeholder || r.badlist_hard || !r.RecipeName?.trim()) continue;
      const name = String(r.RecipeName).replace(/\s+/g, ' ').trim();
      const ingredients = parseIndicIngredients(r.IngredientsList);
      const ingCount = ingredients.length;
      const qStats = analyzeIngredientQuantities(ingredients);
      const hasGramMl = ingredients.some(line => GRAM_ML_RE.test(line));
      const latin = isMostlyLatin(name) && (!ingCount || isMostlyLatin(ingredients.slice(0, 5).join(' ')));

      const coreAll = [];
      const coreDistinct = [];
      const seenCore = new Set();
      for (const line of ingredients) {
        const c = extractCoreIngredient(line);
        if (!c || seenCore.has(c)) continue;
        seenCore.add(c);
        coreAll.push(c);
        if (!COMMON_PANTRY.has(c)) coreDistinct.push(c);
      }
      const coreIngredients = (coreDistinct.length >= 2 ? coreDistinct : coreAll).slice(0, 8);
      const cleanTitle = cleanTitleForEmbed(name);
      const normKey = normalizeTitleKey(cleanTitle);
      const servings = finitePos(r.Servings_num);
      const stepCount = Number(r.StepCount) > 0 ? Number(r.StepCount) : 0;
      const ratingCount = Number(r.RatingCount) > 0 ? Number(r.RatingCount) : 0;

      const rec = {
        id: `indic:${r.recipe_id}`,
        source: 'indic',
        name,
        clean_title: cleanTitle,
        norm_key: normKey,
        site: String(r.SourceSite || 'unknown'),
        url: r.URL ? String(r.URL) : '',
        lang: String(r.Lang_base || 'unknown'),
        is_latin: latin,
        servings,
        servings_raw: r.Servings ? String(r.Servings).trim().slice(0, 40) : '',
        prep_time_mins: finitePos(r.PrepTimeMins),
        cook_time_mins: finitePos(r.CookTimeMins),
        diet_hint: r.Diet_pre_r6 ? String(r.Diet_pre_r6).trim() : '',
        step_count: stepCount,
        ingredient_count: ingCount,
        qty_ratio: qStats.qtyRatio,
        caloric_ing_count: qStats.caloricTotal,
        caloric_qty_ratio: qStats.caloricQtyRatio,
        unquantified_cooking_medium: qStats.unquantifiedCookingMedium,
        unquantified_mains: qStats.unquantifiedMains,
        has_gram_ml: hasGramMl,
        has_real_url: Boolean(r.has_real_url),
        badlist_any: Boolean(r.badlist_any),
        rating_count: ratingCount,
        core_ingredients: coreIngredients,
        ingredients: ingredients.slice(0, 40),
      };
      rec.quality_score = computeQualityScore(rec);

      indicCount++;
      if (latin) latinCount++;
      if (latin && servings && servings <= 30 && ingCount >= 2 && qStats.qtyRatio >= 0.5 && qStats.caloricQtyRatio >= 0.7) {
        nutritionReadyCount++;
      }
      await writeRecord(rec);
    }
    rowStart = rowEnd;
  }

  const rdbRaw = JSON.parse((await readFile(resolve(root, 'dist/sources/recipedb-index.json'), 'utf8')).replace(/^\uFEFF/, ''));
  for (const row of rdbRaw) {
    const sourceId = String(row.id);
    const name = String(row.title || '').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    const detail = rdbDetails.get(sourceId);
    const ingredients = detail ? detail.lines.map(l => l.raw) : [];
    const ingCount = ingredients.length;
    const qStats = analyzeIngredientQuantities(ingredients);
    const hasGramMl = ingredients.some(line => GRAM_ML_RE.test(line));
    const coreDistinct = [];
    const coreAll = [];
    const seenCore = new Set();
    for (const line of ingredients) {
      const c = extractCoreIngredient(line);
      if (!c || seenCore.has(c)) continue;
      seenCore.add(c);
      coreAll.push(c);
      if (!COMMON_PANTRY.has(c)) coreDistinct.push(c);
    }
    const coreIngredients = (coreDistinct.length >= 2 ? coreDistinct : coreAll).slice(0, 8);
    const cleanTitle = cleanTitleForEmbed(name);
    const normKey = normalizeTitleKey(cleanTitle);
    const servings = finitePos(row.servings);

    const rec = {
      id: `recipedb:${sourceId}`,
      source: 'recipedb',
      name,
      clean_title: cleanTitle,
      norm_key: normKey,
      site: 'recipedb',
      url: `https://cosylab.iiitd.edu.in/recipedb/search_recipeInfo/${sourceId}`,
      lang: 'en',
      is_latin: isMostlyLatin(name),
      servings,
      servings_raw: row.servings ? String(row.servings).trim() : '',
      prep_time_mins: null,
      cook_time_mins: null,
      diet_hint: '',
      step_count: 0,
      ingredient_count: ingCount,
      qty_ratio: qStats.qtyRatio,
      caloric_ing_count: qStats.caloricTotal,
      caloric_qty_ratio: qStats.caloricQtyRatio,
      unquantified_mains: qStats.unquantifiedMains,
      has_gram_ml: hasGramMl,
      has_real_url: true,
      badlist_any: false,
      rating_count: 0,
      core_ingredients: coreIngredients,
      ingredients: ingredients.slice(0, 40),
    };
    rec.quality_score = computeQualityScore(rec);

    rdbCount++;
    if (rec.is_latin) latinCount++;
    if (rec.is_latin && servings && servings <= 30 && ingCount >= 2 && qStats.qtyRatio >= 0.5 && qStats.caloricQtyRatio >= 0.7) {
      nutritionReadyCount++;
    }
    await writeRecord(rec);
  }

  gzip.end();
  await new Promise((res, rej) => {
    out.on('finish', res);
    out.on('error', rej);
  });

  console.log(JSON.stringify({
    outPath,
    indicCount,
    rdbCount,
    total: indicCount + rdbCount,
    latinCount,
    nutritionReadyCount,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
