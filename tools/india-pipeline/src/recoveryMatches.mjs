import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { REQUIRED_NUTRIENTS } from '../../pack-builder/src/index.ts';
import { readConfig } from './config.mjs';
import { loadRecoveryData } from './trialPlans.mjs';
import { DEFAULT_MODEL, proposeMatches } from './opencode.mjs';
import { key } from './sources.mjs';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
const stop = new Set('of and the ground fresh finely large small medium whole pieces your favourite with food raw'.split(' '));
function tokens(name) {
  return new Set(key(name).split(' ').filter(word => word.length > 2 && !stop.has(word))
    .map(word => word.replace(/ies$/, 'y').replace(/(?:ches|shes)$/, match => match.slice(0, -2)).replace(/s$/, '')));
}

export function referenceSearch(profiles) {
  const references = [...profiles.entries()].filter(([, profile]) =>
    REQUIRED_NUTRIENTS.every(name => Number.isFinite(profile.values[name])))
    .map(([id, profile]) => ({ id, name: profile.name, words: tokens(profile.name) }));
  const frequency = new Map();
  for (const { words } of references) for (const token of words) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  return (name, limit = 10) => {
    const words = tokens(name);
    return references.map(reference => {
      let score = 0;
      for (const word of words) if (reference.words.has(word)) score += 1 / Math.log2(2 + frequency.get(word));
      return { id: reference.id, name: reference.name, score: score / Math.sqrt(reference.words.size || 1) };
    }).filter(reference => reference.score > 0.03).sort((a, b) => b.score - a.score).slice(0, limit)
      .map(({ id, name }) => ({ id, name }));
  };
}

export function proposeRecoveryTasks(rows, selected, profiles, limit) {
  const search = referenceSearch(profiles);
  const tasks = new Map();
  const variants = rows.filter(row => selected.has(row.dishId) && row.ingredientBlockers?.length)
    .sort((a, b) => a.ingredientBlockers.length - b.ingredientBlockers.length);
  for (const variant of variants) {
    for (const item of variant.ingredientBlockers) {
      if (item.issue !== 'Ingredient profile missing' || !item.raw || !item.name) continue;
      const candidates = search(item.name);
      if (!candidates.length) continue;
      const taskId = createHash('sha256').update(key(item.name)).digest('hex').slice(0, 18);
      if (tasks.has(taskId)) continue;
      tasks.set(taskId, { taskId, recipeId: variant.id, dish: variant.name, ingredient: item.raw,
        ingredientName: item.name, candidates });
      if (tasks.size >= limit) return [...tasks.values()];
    }
  }
  return [...tasks.values()];
}

async function main() {
  const [base, screen, targetsFile, destination, limitArg = '18'] = process.argv.slice(2);
  const limit = Number(limitArg);
  if (!destination || !Number.isInteger(limit) || limit < 1) {
    throw new Error('Usage: node src/recoveryMatches.mjs <config> <screening JSON> <target IDs JSON> <output JSON> [task limit]');
  }
  const { config } = await readConfig(base);
  const [rows, targets, { profiles }] = await Promise.all([json(screen), json(targetsFile), loadRecoveryData(config)]);
  const tasks = proposeRecoveryTasks(rows, new Set(targets), profiles, limit);
  const output = resolve(destination);
  const cache = join(dirname(output), 'opencode-cache');
  await mkdir(cache, { recursive: true });
  const results = await proposeMatches(tasks, cache, DEFAULT_MODEL, 6);
  await writeFile(output, JSON.stringify(results, null, 2) + '\n');
  console.log({ model: DEFAULT_MODEL, tasks: results.length, suggestions: results.filter(x => x.profileId).length,
    errors: results.filter(x => x.error).length });
}

if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
