import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { foodSchema, metaSchema } from '../../pack-builder/src/index.ts';
import { NUTRIENTS } from './sources.mjs';

const text = z.string().trim().min(1);
const positive = z.number().finite().positive();
const versioned = { version: text };

const configSchema = z.strictObject({
  indic: z.strictObject({ ...versioned, recipes: text, nutrition: text }),
  recipeDb: z.strictObject({ ...versioned, index: text, details: text.optional() }),
  ifct: z.strictObject({ ...versioned, csv: text }),
  evidence: z.strictObject({ plans: text, pages: text, tables: text, usda: text }).optional(),
  reviews: text.optional(),
  pack: metaSchema,
});

const ingredientReview = z.strictObject({
  raw: z.string().min(1), profileId: text.optional(), grams: positive.optional(),
  retention: z.partialRecord(z.enum(NUTRIENTS), z.number().finite().min(0).max(1)).optional(),
  reference: text,
});

const publishedNutrition = z.strictObject({
  basis: z.enum(['per_100g', 'per_serving']), servingGrams: positive.optional(),
  values: foodSchema.pick({
    kcal: true, protein_g: true, carbs_g: true, fat_g: true, fiber_g: true, sugar_g: true, sat_fat_g: true,
    sodium_mg: true, calcium_mg: true, iron_mg: true, potassium_mg: true,
  }),
});

const recipeReview = z.strictObject({
  dish: text.optional(), aliases: z.array(text).default([]), servings: positive.optional(),
  cookedYieldG: positive.optional(), preparationReviewed: z.boolean().optional(), reference: text,
  publishedNutrition: publishedNutrition.optional(), estimateReviewed: z.boolean().optional(),
  ingredients: z.record(z.string().regex(/^\d+$/), ingredientReview).default({}),
});

export async function readConfig(path) {
  const config = configSchema.parse(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));
  const fromConfig = child => resolve(dirname(path), child);
  config.indic.recipes = fromConfig(config.indic.recipes);
  config.indic.nutrition = fromConfig(config.indic.nutrition);
  config.recipeDb.index = fromConfig(config.recipeDb.index);
  if (config.recipeDb.details) config.recipeDb.details = fromConfig(config.recipeDb.details);
  config.ifct.csv = fromConfig(config.ifct.csv);
  if (config.evidence) {
    for (const key of Object.keys(config.evidence)) config.evidence[key] = fromConfig(config.evidence[key]);
  }
  if (config.reviews) config.reviews = fromConfig(config.reviews);
  const reviews = config.reviews
    ? z.record(z.string().regex(/^(indic|recipedb):\d+$/), recipeReview)
      .parse(JSON.parse((await readFile(config.reviews, 'utf8')).replace(/^\uFEFF/, '')))
    : {};
  return { config, reviews };
}
