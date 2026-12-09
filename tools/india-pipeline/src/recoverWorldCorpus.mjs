import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';
import { readCsv } from '../../pack-builder/src/index.ts';

const DEFAULT_CORPUS = 'tools/india-pipeline/dist/recipe-db-world/corpus.jsonl.gz';
const DEFAULT_RECOVERY_DIR = 'tools/india-pipeline/dist/recipe-db-world/recovery';
const DEFAULT_OUT = 'tools/india-pipeline/dist/recipe-db-world/world_corpus_enriched.jsonl.gz';

function normTitle(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&amp;/g, ' and ')
    .replace(/&#39;/g, "'")
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanDisplayTitle(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseYieldServings(servingsVal, yieldVal) {
  // 1. Explicit numeric servings field
  if (servingsVal !== null && servingsVal !== undefined && servingsVal !== '' && servingsVal !== 'NA') {
    const n = Number(servingsVal);
    if (Number.isFinite(n) && n > 0 && n <= 200) return { servings: Math.round(n * 10) / 10, source: 'recovery_servings' };
  }
  // 2. Parse descriptive yield ("12 muffins", "24 cookies", "6-8 servings", "2 dozen", "8 slices")
  const y = String(yieldVal || '').trim();
  if (!y || y === 'NA') return null;

  const dozen = /^(\d+(?:\.\d+)?)\s+dozen\b/i.exec(y);
  if (dozen && Number(dozen[1]) > 0) {
    const n = Number(dozen[1]) * 12;
    if (n > 0 && n <= 200) return { servings: n, source: 'recovery_yield_dozen' };
  }

  const m = /(?:^|\b)(?:makes|yields?|serves)?\s*(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*(\d+(?:\.\d+)?))?\s*(servings?|portions?|people|persons?|muffins?|cookies?|biscuits?|cupcakes?|brownies?|bars?|squares?|slices?|pieces?|rolls?|buns?|pancakes?|waffles?|crepes?|tacos?|enchiladas?|burritos?|quesadillas?|empanadas?|dumplings?|gyoza|spring rolls?|egg rolls?|meatballs?|patties|burgers?|sandwiches?|wraps?|skewers?|kabobs?|kebabs?|wings?|chops?|fillets?|steaks?|bowls?|glasses?|cups?|drinks?|cocktails?|smoothies?|shots?|tarts?|scones?|donuts?|doughnuts?|bagels?|tortillas?|flatbreads?|naan|rotis?|parathas?|samosas?|pakoras?|vadas?|idlis?|dosas?|ladoos?|truffles?|macarons?|profiteroles?|tamales?|arepas?|pierogis?|blintzes?|fritters?|croquettes?|bruschetta|crostini)\b/i.exec(y);
  if (m) {
    const low = Number(m[1]);
    const high = m[2] ? Number(m[2]) : low;
    const mid = (low + high) / 2;
    if (Number.isFinite(mid) && mid > 0 && mid <= 200) {
      return { servings: Math.round(mid * 10) / 10, source: 'recovery_yield_count' };
    }
  }
  // Reject vague single-container yields like "1 cake", "1 pie", "1 loaf", "1 batch" (let repair handle serving count)
  return null;
}

function classifyCategory(title, rawCat, keywords) {
  const blob = `${rawCat || ''} ${keywords || ''} ${title || ''}`.toLowerCase();
  const titleL = (title || '').toLowerCase();

  if (/\b(?:beverage|beverages|drink|drinks|cocktail|smoothie|shake|milkshake|punch|lemonade|limeade|tea|coffee|latte|espresso|cocoa|hot chocolate|cider|sangria|margarita|mojito|lassi|chai|juice|agua fresca|horchata)\b/.test(blob) &&
      !/\b(?:cake|cookie|bread|chicken|beef|pork|sauce|marinade|glaze)\b/.test(titleL)) {
    return 'beverage';
  }
  if (/\b(?:dessert|desserts|cake|cupcake|cookie|cookies|brownie|pie|tart|cheesecake|pudding|custard|ice cream|sorbet|gelato|mousse|tiramisu|baklava|churro|flan|creme brulee|macaron|truffle|fudge|candy|halwa|kheer|gulab jamun|ladoo|barfi|jalebi|payasam|sweet|cobbler|crisp|crumble|pastry|donut|doughnut|cannoli|panna cotta|meringue|shortbread|biscotti|strudel|torte|parfait)\b/.test(blob)) {
    return 'dessert_sweet';
  }
  if (/\b(?:sauce|sauces|dressing|vinaigrette|marinade|glaze|dip|salsa|chutney|relish|pickle|pickles|jam|jelly|marmalade|preserve|pesto|aioli|gravy|guacamole|hummus|tzatziki|chimichurri|harissa|mayonnaise|ketchup|syrup|rub|seasoning|spice mix|masala powder|condiment)\b/.test(titleL) ||
      /^(?:sauces|salad dressings|spreads|chutneys|jams|jellies|condiments)$/i.test(String(rawCat || '').trim())) {
    return 'sauce_condiment';
  }
  if (/\b(?:soup|soups|chowder|bisque|broth|consomme|gazpacho|ramen|pho|miso soup|minestrone|gumbo|borscht|tom yum|tom kha|rasam|shorba|soto|laksa|pozole|menudo|sinigang|caldo|sancocho|bouillabaisse|avgolemono)\b/.test(blob)) {
    return 'soup';
  }
  if (/\b(?:salad|salads|slaw|coleslaw|tabbouleh|fattoush|ceviche|raita|kachumber|som tam|caprese|nicoise|waldorf|caesar)\b/.test(titleL) ||
      /\bsalad\b/i.test(String(rawCat || ''))) {
    return 'salad';
  }
  if (/\b(?:breakfast|brunch|pancake|pancakes|waffle|waffles|omelet|omelette|frittata|scrambled eggs|french toast|porridge|oatmeal|granola|crepe|crepes|shakshuka|huevos|chilaquiles|congee|upma|poha|idli|dosa|paratha|bagel|scone|muffin|muffins|quiche|eggs benedict)\b/.test(blob)) {
    return 'breakfast';
  }
  if (/\b(?:bread|breads|yeast breads|quick breads|roll|rolls|bun|buns|biscuit|focaccia|ciabatta|brioche|baguette|sourdough|naan|roti|chapati|tortilla|pita|flatbread|pretzel|croissant|empanada dough|pizza crust|pizza dough|cornbread|challah)\b/.test(titleL) ||
      /\bbreads?\b/i.test(String(rawCat || ''))) {
    return 'bread_baked';
  }
  if (/\b(?:pasta|spaghetti|lasagna|lasagne|fettuccine|penne|rigatoni|macaroni|ravioli|gnocchi|tortellini|linguine|carbonara|bolognese|alfredo|pad thai|lo mein|chow mein|udon|soba|yakisoba|japchae|pad see ew|noodle|noodles|vermicelli|spätzle|spaetzle|pierogi)\b/.test(blob)) {
    return 'pasta_noodle';
  }
  if (/\b(?:risotto|paella|biryani|pulao|pulav|pilaf|fried rice|jambalaya|arroz|bibimbap|donburi|oyakodon|katsudon|sushi|onigiri|jollof|khichdi|pongal|couscous|quinoa bowl|grain bowl|polenta|grits)\b/.test(blob) ||
      /\brice\b/.test(titleL)) {
    return 'rice_grain';
  }
  if (/\b(?:curry|curries|stew|stews|chili|chilli con carne|ragu|ragout|goulash|tagine|tajine|korma|vindaloo|tikka masala|butter chicken|dal|dhal|daal|sambar|rajma|chana masala|rendang|massaman|panang|feijoada|cassoulet|bourguignon|stroganoff|casserole|hotpot|pot roast|braised)\b/.test(blob)) {
    return 'curry_stew';
  }
  if (/\b(?:appetizer|appetizers|snack|snacks|starter|finger food|hors d|tapas|bruschetta|crostini|spring roll|egg roll|samosa|pakora|dumpling|gyoza|dim sum|empanada|croquette|fritter|wings|nachos|quesadilla|tostada|falafel|satay|skewer|mezze|antipasto|popcorn|chips|crackers|bhel|chaat)\b/.test(blob)) {
    return 'appetizer_snack';
  }
  if (/\b(?:side dish|vegetable|vegetables|potatoes|mashed potato|roasted veggies|sabzi|stir fry veg|greens|beans side)\b/.test(String(rawCat || '').toLowerCase())) {
    return 'side_dish';
  }
  return 'main_dish';
}

function inferCookingMethod(title, instructions, keywords, category) {
  const blob = `${title || ''} ${keywords || ''} ${instructions || ''}`.toLowerCase();
  if (/\b(?:deep[- ]?fry|deep[- ]?fried|deep[- ]?frying|deep fryer|375 degrees?.*oil|submerge in hot oil|fry until golden brown in (?:deep|2 inches|3 inches))\b/.test(blob)) {
    return 'deep_fried';
  }
  if (/\b(?:shallow[- ]?fry|pan[- ]?fry|pan[- ]?fried|fry in (?:a little|2 tbsp|3 tbsp|hot) oil|skillet.*fry)\b/.test(blob)) {
    return 'shallow_fried';
  }
  if (/\b(?:grill|grilled|grilling|barbecue|barbeque|bbq|broil|broiled|charcoal|tandoor)\b/.test(blob)) {
    return 'grilled';
  }
  if (/\b(?:bake|baked|baking|roast|roasted|roasting|preheat oven|oven to \d{3})\b/.test(blob)) {
    return 'baked_roasted';
  }
  if (/\b(?:steam|steamed|steaming|steamer basket)\b/.test(blob)) {
    return 'steamed';
  }
  if (/\b(?:simmer|stew|braise|slow cook|crockpot|pressure cook|instant pot|bring to a boil.*reduce heat)\b/.test(blob)) {
    return 'simmered_stew';
  }
  if (/\b(?:stir[- ]?fry|saute|sauté|sauteed|brown (?:the )?(?:onion|meat|beef|chicken)|heat oil in a (?:pan|skillet|wok))\b/.test(blob)) {
    return 'sauteed';
  }
  if (/\b(?:boil|poach|blanch)\b/.test(blob)) {
    return 'boiled';
  }
  if (category === 'salad' || category === 'beverage' || /\b(?:no[- ]?cook|no[- ]?bake|raw|blend until smooth|toss together|chill until set)\b/.test(blob)) {
    return 'raw_or_blended';
  }
  return 'unknown';
}

function publisherKey(url) {
  const u = String(url || '');
  if (u.includes('geniuskitchen.com') || u.includes('food.com')) {
    const m = /-(\d+)\/?$/.exec(u) || /\/(\d+)\/?$/.exec(u);
    return m ? `fc:${m[1]}` : null;
  }
  if (u.includes('allrecipes.com')) {
    const m = /\/recipe\/(\d+)/.exec(u);
    return m ? `ar:${m[1]}` : null;
  }
  return null;
}

async function writeGzJsonl(path, rows) {
  const gz = createGzip({ level: 6 });
  const out = createWriteStream(path);
  gz.pipe(out);
  for (const row of rows) {
    if (!gz.write(JSON.stringify(row) + '\n')) {
      await new Promise(r => gz.once('drain', r));
    }
  }
  gz.end();
  await new Promise((res, rej) => { out.on('finish', res); out.on('error', rej); });
}

async function main() {
  const { values } = parseArgs({
    options: {
      corpus: { type: 'string', default: DEFAULT_CORPUS },
      recoveryDir: { type: 'string', default: DEFAULT_RECOVERY_DIR },
      out: { type: 'string', default: DEFAULT_OUT },
    },
  });

  const t0 = Date.now();
  const corpusPath = resolve(values.corpus);
  const recoveryDir = resolve(values.recoveryDir);
  const outPath = resolve(values.out);

  // 1. Load corpus and gather publisher keys
  const rawRecipes = [];
  const neededFc = new Set();
  const neededAr = new Set();

  const rl = createInterface({ input: createReadStream(corpusPath).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    rawRecipes.push(r);
    const pk = publisherKey(r.publisher);
    if (pk?.startsWith('fc:')) neededFc.add(pk.slice(3));
    else if (pk?.startsWith('ar:')) neededAr.add(pk.slice(3));
  }
  console.log(`Loaded ${rawRecipes.length} RecipeDB rows (fc=${neededFc.size}, ar=${neededAr.size}).`);

  const metaByKey = new Map();

  // 2. Stream Food.com CSV (704 MB) for matched IDs only
  const fcCsv = join(recoveryDir, 'foodcom.csv');
  if (existsSync(fcCsv)) {
    let scanned = 0, matched = 0;
    for await (const row of readCsv(fcCsv, ['RecipeId', 'RecipeCategory', 'Keywords', 'AggregatedRating', 'ReviewCount', 'Calories', 'RecipeServings', 'RecipeYield', 'RecipeInstructions'])) {
      scanned++;
      const id = row.RecipeId?.trim();
      if (!neededFc.has(id)) continue;
      matched++;
      metaByKey.set(`fc:${id}`, {
        category: row.RecipeCategory || '',
        keywords: row.Keywords || '',
        rating: Number(row.AggregatedRating) || 0,
        reviews: Number(row.ReviewCount) || 0,
        pub_kcal: Number(row.Calories) || null,
        rec_servings: parseYieldServings(row.RecipeServings, row.RecipeYield),
        instructions: (row.RecipeInstructions || '').slice(0, 1200),
      });
    }
    console.log(`Food.com CSV: scanned ${scanned} rows, matched ${matched}/${neededFc.size} (${((Date.now() - t0) / 1000).toFixed(1)}s).`);
  }

  // 3. Also check foodcom-live.jsonl if present
  const fcLive = join(recoveryDir, 'foodcom-live.jsonl');
  if (existsSync(fcLive)) {
    const lrl = createInterface({ input: createReadStream(fcLive), crlfDelay: Infinity });
    let liveHits = 0;
    for await (const line of lrl) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const pk = publisherKey(obj.url || obj.publisher || '');
        if (!pk || metaByKey.has(pk)) continue;
        const serv = parseYieldServings(obj.servings, obj.recipeYield || obj.yield);
        if (serv || obj.category || obj.instructions) {
          metaByKey.set(pk, {
            category: obj.category || '',
            keywords: Array.isArray(obj.keywords) ? obj.keywords.join(' ') : String(obj.keywords || ''),
            rating: Number(obj.rating) || 0,
            reviews: Number(obj.reviewCount || obj.reviews) || 0,
            pub_kcal: Number(obj.calories) || null,
            rec_servings: serv,
            instructions: String(obj.instructions || '').slice(0, 1200),
          });
          liveHits++;
        }
      } catch {}
    }
    if (liveHits) console.log(`Food.com live JSONL: added ${liveHits} extra records.`);
  }

  // 4. Stream Allrecipes CSV (47.5 MB) for matched IDs only
  const arCsv = join(recoveryDir, 'allrecipes.csv');
  if (existsSync(arCsv)) {
    let scanned = 0, matched = 0;
    for await (const row of readCsv(arCsv, ['url', 'category', 'rating', 'review_count', 'directions', 'servings', 'yield', 'calories'])) {
      scanned++;
      const m = /\/recipe\/(\d+)/.exec(row.url || '');
      if (!m || !neededAr.has(m[1])) continue;
      matched++;
      metaByKey.set(`ar:${m[1]}`, {
        category: row.category || '',
        keywords: '',
        rating: Number(row.rating) || 0,
        reviews: Number(row.review_count) || 0,
        pub_kcal: Number(row.calories) || null,
        rec_servings: parseYieldServings(row.servings, row.yield),
        instructions: (row.directions || '').slice(0, 1200),
      });
    }
    console.log(`Allrecipes CSV: scanned ${scanned} rows, matched ${matched}/${neededAr.size} (${((Date.now() - t0) / 1000).toFixed(1)}s).`);
  }

  // 5. Enrich every recipe and deduplicate exact normalized titles within each cuisine
  let recoveredServings = 0;
  let stillMissingServings = 0;
  let matchedRecovery = 0;
  const catCounts = new Map();
  const methodCounts = new Map();
  const byGroup = new Map();

  for (const r of rawRecipes) {
    const pk = publisherKey(r.publisher);
    const meta = pk ? metaByKey.get(pk) : null;
    if (meta) matchedRecovery++;

    let servings = Number(r.servings) > 0 ? Number(r.servings) : null;
    let servingEvidence = r.serving_evidence || (servings ? 'stated' : 'unknown');
    if (!servings && meta?.rec_servings) {
      servings = meta.rec_servings.servings;
      servingEvidence = meta.rec_servings.source;
      recoveredServings++;
    }
    if (!servings) stillMissingServings++;

    const cleanName = cleanDisplayTitle(r.canonical_name);
    const dishCategory = classifyCategory(cleanName, meta?.category, meta?.keywords);
    const cookingMethod = inferCookingMethod(cleanName, meta?.instructions, meta?.keywords, dishCategory);

    catCounts.set(dishCategory, (catCounts.get(dishCategory) || 0) + 1);
    methodCounts.set(cookingMethod, (methodCounts.get(cookingMethod) || 0) + 1);

    const enriched = {
      rep_id: r.rep_id,
      canonical_name: cleanName,
      canonical_key: normTitle(cleanName),
      cuisine: r.cuisine || 'Other',
      source_region: r.source_region || r.cuisine || 'Other',
      publisher: r.publisher || null,
      servings,
      serving_evidence: servingEvidence,
      dish_category: dishCategory,
      cooking_method: cookingMethod,
      rating: meta?.rating ?? 0,
      reviews: meta?.reviews ?? 0,
      ref_pub_kcal: meta?.pub_kcal ?? null,
      ingredients: Array.isArray(r.ingredients) ? r.ingredients : [],
    };

    const gKey = `${enriched.cuisine}:::${enriched.canonical_key}`;
    if (!byGroup.has(gKey)) byGroup.set(gKey, []);
    byGroup.get(gKey).push(enriched);
  }

  // Pick best representative per (cuisine, canonical_key) cluster
  const deduped = [];
  for (const [, group] of byGroup) {
    group.sort((a, b) => {
      const sa = a.servings > 0 ? 1 : 0;
      const sb = b.servings > 0 ? 1 : 0;
      if (sb !== sa) return sb - sa;
      const ia = a.ingredients.length >= 2 ? 1 : 0;
      const ib = b.ingredients.length >= 2 ? 1 : 0;
      if (ib !== ia) return ib - ia;
      if (b.reviews !== a.reviews) return b.reviews - a.reviews;
      if (b.rating !== a.rating) return b.rating - a.rating;
      return b.ingredients.length - a.ingredients.length;
    });
    const best = group[0];
    const aliases = [...new Set(group.slice(1).map(g => g.canonical_name).filter(n => n && n.toLowerCase() !== best.canonical_name.toLowerCase()))].slice(0, 8);
    deduped.push({
      ...best,
      cluster_size: group.length,
      aliases,
    });
  }

  await mkdir(join(outPath, '..'), { recursive: true });
  await writeGzJsonl(outPath, deduped);

  const dedupedWithServ = deduped.filter(d => d.servings > 0).length;
  const dedupedNoServ = deduped.length - dedupedWithServ;
  const summary = {
    created_at: new Date().toISOString(),
    elapsed_sec: +((Date.now() - t0) / 1000).toFixed(1),
    raw_recipes: rawRecipes.length,
    matched_recovery_archive: matchedRecovery,
    recovered_servings_offline: recoveredServings,
    raw_still_missing_servings: stillMissingServings,
    deduped_dishes: deduped.length,
    deduped_with_servings: dedupedWithServ,
    deduped_missing_servings: dedupedNoServ,
    category_breakdown: Object.fromEntries([...catCounts.entries()].sort((a, b) => b[1] - a[1])),
    cooking_method_breakdown: Object.fromEntries([...methodCounts.entries()].sort((a, b) => b[1] - a[1])),
    output: outPath,
  };
  await writeFile(join(outPath, '..', 'world_recovery_summary.json'), JSON.stringify(summary, null, 2));
  console.log('\n=== WORLD CORPUS OFFLINE RECOVERY SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.main) {
  main().catch(err => { console.error(err); process.exitCode = 1; });
}
