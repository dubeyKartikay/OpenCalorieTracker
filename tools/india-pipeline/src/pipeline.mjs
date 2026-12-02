import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { load } from 'cheerio';
import { buildPack } from '../../pack-builder/src/index.ts';
import {
  indicIngredients, indicRecipes, key, readIfct, readIndicEstimates, recipeDbDetails, recipeDbIndex,
} from './sources.mjs';
import { assessCoverage, calculate, ingredientEvidence, ingredientIndex } from './nutrition.mjs';
import { DEFAULT_MODEL, proposeMatches } from './opencode.mjs';
import { loadEvidence, resolveEvidence } from './recipeEvidence.mjs';

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function fingerprint(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return { file: basename(path), sha256: digest.digest('hex') };
}

async function collectDishes(config, reviews) {
  const dishes = new Map();
  const seen = new Set();
  const sources = [
    indicRecipes(config.indic.recipes, config.indic.version),
    recipeDbIndex(config.recipeDb.index, config.recipeDb.version),
  ];
  for (const source of sources) {
    for await (const recipe of source) {
      if (seen.has(recipe.id)) throw new Error(`Duplicate recipe ID: ${recipe.id}`);
      seen.add(recipe.id);
      const review = reviews[recipe.id];
      const name = review?.dish ?? recipe.name.replace(/\s+recipe\s*$/i, '').trim();
      const titleKey = key(name);
      if (!titleKey) continue;
      let dish = dishes.get(titleKey);
      if (!dish) {
        dish = { dishId: `in:${hash(titleKey).slice(0, 24)}`, name, recipes: [] };
        dishes.set(titleKey, dish);
      }
      dish.recipes.push(recipe);
    }
  }
  for (const id of Object.keys(reviews)) {
    if (!seen.has(id)) throw new Error(`Review references an unknown recipe: ${id}`);
  }
  return [...dishes.values()];
}

function sampleDishes(dishes, limit, offset) {
  if (limit === Infinity) return dishes;
  const groups = { both: [], indic: [], recipedb: [] };
  for (const dish of dishes) {
    const sources = new Set(dish.recipes.map(recipe => recipe.source));
    groups[sources.size === 2 ? 'both' : dish.recipes[0].source].push(dish);
  }
  for (const group of Object.values(groups)) group.sort((a, b) => a.dishId.localeCompare(b.dishId));
  const sample = [];
  let skipped = 0;
  for (let index = 0; sample.length < limit; index++) {
    let added = false;
    for (const group of Object.values(groups)) {
      const dish = group[index];
      if (!dish) continue;
      added = true;
      if (skipped < offset) {
        skipped++;
        continue;
      }
      sample.push({ ...dish, recipes: [
        dish.recipes.find(recipe => recipe.source === 'indic' && recipe.servings)
          ?? dish.recipes.find(recipe => recipe.source === 'indic'),
        dish.recipes.find(recipe => recipe.source === 'recipedb' && recipe.servings)
          ?? dish.recipes.find(recipe => recipe.source === 'recipedb'),
      ].filter(Boolean) });
      if (sample.length === limit) break;
    }
    if (!added) break;
  }
  return sample;
}

async function mapBatches(values, size, operation) {
  for (let offset = 0; offset < values.length; offset += size) {
    await Promise.all(values.slice(offset, offset + size).map(operation));
  }
}

function packFood(entry) {
  const { recipe, dish, result, review } = entry;
  const aliases = new Map();
  const clean = value => /&(?:#\w+|[a-z]+);/i.test(value) ? load(value, {}, false).text() : value;
  const name = clean(result.label ?? recipe.name);
  for (const alias of [dish.name, recipe.name, ...(review?.aliases ?? [])].map(clean)) {
    if (key(alias) !== key(name)) aliases.set(key(alias), { alias });
  }
  const categories = {
    published_estimate: 'Published recipe estimate',
    ingredient_sum: 'Calculated recipe estimate',
    source_recipe_nutrition: 'Source recipe nutrition',
    standard_recipe_estimate: 'Standard recipe estimate',
  };
  return {
    id: recipe.id, name, prep_state: 'prepared', basis: result.basis,
    serving_g: result.servingGrams, aliases: [...aliases.values()], ...result.values,
    category: categories[result.method],
    ...(result.confidence !== undefined && { quality_score: result.confidence }),
  };
}

function writeDatabase(path, details) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      BEGIN;
      CREATE TABLE build_inputs (id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload)));
      CREATE TABLE ingredient_profiles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)));
      CREATE TABLE dishes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE recipe_variants (
        id TEXT PRIMARY KEY, dish_id TEXT NOT NULL REFERENCES dishes(id),
        source TEXT NOT NULL, source_id TEXT NOT NULL, name TEXT NOT NULL, source_url TEXT,
        payload TEXT NOT NULL CHECK(json_valid(payload)), UNIQUE(source, source_id));
      CREATE INDEX variants_by_dish ON recipe_variants(dish_id);
      CREATE TABLE recipe_ingredients (
        recipe_id TEXT NOT NULL REFERENCES recipe_variants(id), position INTEGER NOT NULL CHECK(position >= 0),
        raw TEXT NOT NULL, profile_id TEXT REFERENCES ingredient_profiles(id), grams REAL CHECK(grams > 0),
        payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(recipe_id, position));
      CREATE TABLE recipe_results (
        recipe_id TEXT PRIMARY KEY REFERENCES recipe_variants(id), method TEXT NOT NULL, basis TEXT,
        baseline TEXT NOT NULL CHECK(json_valid(baseline)), result TEXT NOT NULL CHECK(json_valid(result)));
      CREATE TABLE match_proposals (
        task_id TEXT PRIMARY KEY, candidate_profile_id TEXT REFERENCES ingredient_profiles(id),
        payload TEXT NOT NULL CHECK(json_valid(payload)));
    `);
    const inputInsert = db.prepare('INSERT INTO build_inputs VALUES (?, ?)');
    for (const [id, input] of Object.entries(details.inputs)) inputInsert.run(id, JSON.stringify(input));
    const profileInsert = db.prepare('INSERT INTO ingredient_profiles VALUES (?, ?, ?)');
    for (const profile of details.profiles) profileInsert.run(profile.id, profile.name, JSON.stringify(profile));
    const dishInsert = db.prepare('INSERT INTO dishes VALUES (?, ?)');
    for (const dish of details.dishes) dishInsert.run(dish.dishId, dish.name);
    const variantInsert = db.prepare('INSERT INTO recipe_variants VALUES (?, ?, ?, ?, ?, ?, ?)');
    const ingredientInsert = db.prepare('INSERT INTO recipe_ingredients VALUES (?, ?, ?, ?, ?, ?)');
    const resultInsert = db.prepare('INSERT INTO recipe_results VALUES (?, ?, ?, ?, ?)');
    const proposalInsert = db.prepare('INSERT INTO match_proposals VALUES (?, ?, ?)');
    for (const entry of details.entries) {
      const { recipe, dishId, baseline, result, review } = entry;
      variantInsert.run(recipe.id, dishId, recipe.source, recipe.sourceId, recipe.name, recipe.url || null,
        JSON.stringify({ ...recipe, ingredientText: undefined, review }));
      for (const line of entry.lines) {
        ingredientInsert.run(recipe.id, line.position, line.raw, line.profileId, line.grams, JSON.stringify(line));
      }
      resultInsert.run(recipe.id, result.method, result.basis, JSON.stringify(baseline), JSON.stringify(result));
    }
    for (const proposal of details.proposals) {
      proposalInsert.run(proposal.taskId, proposal.profileId, JSON.stringify(proposal));
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function countBy(items, getKey) {
  const counts = new Map();
  for (const item of items) {
    const key = getKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

function collectTasks(entries, index, limit) {
  const tasks = new Map();
  const queues = entries.map(({ recipe, originalLines }) => ({
    recipe, lines: originalLines.filter(line => !line.profileId && line.candidates.length),
  })).filter(entry => entry.lines.length);
  for (let position = 0; tasks.size < limit; position++) {
    let available = false;
    for (const { recipe, lines } of queues) {
      const line = lines[position];
      if (!line) continue;
      available = true;
      const taskId = hash(JSON.stringify([key(line.name), key(line.state), line.candidates])).slice(0, 24);
      if (tasks.has(taskId)) continue;
      tasks.set(taskId, {
        taskId, recipeId: recipe.id, position: line.position, dish: recipe.name, ingredient: line.raw,
        state: line.state, candidates: line.candidates.map(id => ({ id, name: index.byId.get(id).name })),
      });
      if (tasks.size >= limit) break;
    }
    if (!available) break;
  }
  return [...tasks.values()];
}

export async function runPipeline(config, reviews, options) {
  const { output, cache, limit, fetchRecipeDb, deepseek, proposalLimit } = options;
  const allDishes = await collectDishes(config, reviews);
  const dishes = sampleDishes(allDishes, limit, options.offset ?? 0);
  const recipes = dishes.flatMap(dish => dish.recipes);
  if (!recipes.length) throw new Error('No eligible recipes were found');
  const ifctProfiles = await readIfct(config.ifct.csv);
  const evidence = await loadEvidence(config.evidence, ifctProfiles);
  const index = ingredientIndex(ifctProfiles);
  const indicIds = new Set(recipes.filter(recipe => recipe.source === 'indic').map(recipe => recipe.sourceId));
  const estimates = await readIndicEstimates(config.indic.nutrition, indicIds);
  const recipeDbDirectory = config.recipeDb.details ?? join(cache, 'recipedb');
  const modelDirectory = join(cache, 'opencode');
  if (fetchRecipeDb) await mkdir(recipeDbDirectory, { recursive: true });
  if (deepseek) await mkdir(modelDirectory, { recursive: true });
  const ingredients = new Map();
  await mapBatches(recipes.filter(recipe => recipe.source === 'recipedb'), 4, async recipe => {
    const detail = await recipeDbDetails(recipe, recipeDbDirectory, fetchRecipeDb);
    ingredients.set(recipe.id, detail.lines);
    Object.assign(recipe, { detailStatus: detail.status, cuisine: detail.cuisine ?? null });
  });
  const entries = [];
  for (const dish of dishes) {
    for (const recipe of dish.recipes) {
      const original = recipe.source === 'indic' ? indicIngredients(recipe.ingredientText) : ingredients.get(recipe.id);
      if (recipe.source === 'indic') recipe.estimate = estimates.get(recipe.sourceId);
      const review = reviews[recipe.id];
      for (const position of Object.keys(review?.ingredients ?? {})) {
        if (!original[Number(position)]) throw new Error(`Review references missing ingredient ${recipe.id}:${position}`);
      }
      const originalLines = ingredientEvidence(original, index, {}, deepseek);
      const baseline = calculate(recipe, originalLines, index);
      const lines = review ? ingredientEvidence(original, index, review.ingredients) : originalLines;
      const plan = evidence?.recipes[recipe.id];
      let result = review ? calculate(recipe, lines, index, review) : baseline;
      if (plan) {
        try {
          result = resolveEvidence(plan, evidence.pages, evidence.tables, evidence.profiles, result);
        } catch (error) {
          throw new Error(`${recipe.id} ${recipe.name}: ${error.message}`, { cause: error });
        }
      }
      entries.push({ dish, dishId: dish.dishId, recipe, review, lines, originalLines, baseline, result });
    }
  }
  const model = options.model ?? DEFAULT_MODEL;
  const proposals = deepseek ? await proposeMatches(collectTasks(entries, index, proposalLimit), modelDirectory, model) : [];
  const entriesById = new Map(entries.map(entry => [entry.recipe.id, entry]));
  const approvedModelMatches = proposals.filter(proposal => proposal.profileId && proposal.profileId ===
    entriesById.get(proposal.recipeId)?.review?.ingredients[proposal.position]?.profileId).length;
  const inputs = {
    indic: { version: config.indic.version, recipes: await fingerprint(config.indic.recipes),
      nutrition: await fingerprint(config.indic.nutrition) },
    recipeDb: { version: config.recipeDb.version, index: await fingerprint(config.recipeDb.index) },
    ifct: { version: config.ifct.version, csv: await fingerprint(config.ifct.csv) },
    reviews: config.reviews ? await fingerprint(config.reviews) : null,
    evidence: config.evidence ? {
      plans: await fingerprint(config.evidence.plans),
      pages: await fingerprint(config.evidence.pages),
      tables: await fingerprint(config.evidence.tables),
      usda: await Promise.all(['food.csv', 'food_nutrient.csv'].map(file => fingerprint(join(config.evidence.usda, file)))),
    } : null,
  };
  const exportable = entries.filter(({ result, review }) =>
    result.values && (result.method !== 'published_estimate' || review?.estimateReviewed));
  const foods = exportable.map(packFood);
  const metrics = {
    inputs,
    availableDishNames: allDishes.length,
    variants: countBy(entries, entry => entry.recipe.source),
    recipeDbDetails: countBy(recipes.filter(recipe => recipe.source === 'recipedb'), recipe => recipe.detailStatus),
    baseline: assessCoverage(entries.map(entry => ({ ...entry, result: entry.baseline }))),
    afterReview: assessCoverage(entries),
    bySource: Object.fromEntries(['indic', 'recipedb'].map(source => [
      source, assessCoverage(entries.filter(entry => entry.recipe.source === source)),
    ])),
    methods: countBy(entries, entry => entry.result.method),
    publisherConflicts: entries.filter(entry => entry.result.publisherConflicts?.length).length,
    publisherOmissions: entries.filter(entry => entry.result.publisherOmissions?.length).length,
    exportable: assessCoverage(exportable),
    estimatesAwaitingReview: entries.filter(({ result, review }) =>
      result.method === 'published_estimate' && !review?.estimateReviewed).length,
    unresolvedReasons: countBy(entries.filter(entry => !entry.result.values).flatMap(entry => entry.result.issues), issue => issue),
    model: deepseek ? { name: model, tasks: proposals.length, proposed: proposals.filter(item => item.profileId).length,
      errors: proposals.filter(item => item.error).length, approvedModelMatches } : null,
    pack: null,
  };
  await mkdir(dirname(output), { recursive: true });
  const staging = await mkdtemp(join(dirname(output), '.india-build-'));
  writeDatabase(join(staging, 'india-build.sqlite'), { inputs, profiles: ifctProfiles, dishes, entries, proposals });
  if (foods.length) {
    const result = await buildPack({ meta: config.pack, foods, warnings: [] }, join(staging, 'india.octpack.sqlite'));
    metrics.pack = { foods: foods.length, optionalNutrients: result.report.coverage };
  }
  await writeFile(join(staging, 'coverage.json'), JSON.stringify(metrics, null, 2) + '\n');
  if (deepseek) await writeFile(join(staging, 'match-proposals.json'), JSON.stringify(proposals, null, 2) + '\n');
  await rename(staging, output);
  return metrics;
}
