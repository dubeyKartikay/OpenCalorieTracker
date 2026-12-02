import { REQUIRED_NUTRIENTS, OPTIONAL_NUTRIENTS } from '../../pack-builder/src/index.ts';
import { servingRange } from './ingredientRecovery.mjs';

const nutrientNames = [...REQUIRED_NUTRIENTS, ...OPTIONAL_NUTRIENTS];
const hasCore = values => values?.kcal > 0 && REQUIRED_NUTRIENTS.every(name =>
  Number.isFinite(values[name]) && values[name] >= 0);

export function plausibleEstimate(values, basis) {
  if (!hasCore(values)) return false;
  const mass = values.protein_g + values.carbs_g + values.fat_g;
  const energy = 4 * (values.protein_g + values.carbs_g) + 9 * values.fat_g;
  return (basis !== 'per_100g' || (mass <= 105 && values.kcal <= 900)) &&
    Math.abs(energy - values.kcal) <= Math.max(25, values.kcal * 0.35);
}

function valuesFor(values, divisor = 1) {
  return Object.fromEntries(nutrientNames.map(name => [name,
    Number.isFinite(values[name]) && values[name] >= 0 ? values[name] / divisor : null]));
}

function fromIngredients(task, profiles) {
  const included = task.lines.filter(line => line.known.id && line.known.grams > 0 &&
    hasCore(profiles.get(line.known.id)?.values));
  if (!included.length) return null;
  const amounts = included.map(line => valuesFor(profiles.get(line.known.id).values, 100 / line.known.grams));
  const total = Object.fromEntries(nutrientNames.map(name => [name,
    amounts.every(values => values[name] !== null) ? amounts.reduce((sum, values) => sum + values[name], 0) : null]));
  const relevantLines = task.lines.filter(line => !line.known.ignored).length;
  const coverage = included.length / relevantLines;
  const yieldRange = servingRange(task.card.recipeYield);
  const yieldValue = yieldRange && (yieldRange.low + yieldRange.high) / 2;
  const grams = included.reduce((sum, line) => sum + line.known.grams, 0);
  const basis = yieldRange && !yieldRange.byMass ? 'per_serving' : 'per_100g';
  const divisor = basis === 'per_serving' ? yieldValue : (yieldValue || grams) / 100;
  const values = valuesFor(total, divisor);
  if (!plausibleEstimate(values, basis)) return null;
  return { method: 'partial_ingredients', basis, values, confidence: Math.min(0.49, coverage * 0.49),
    note: `Calculated from ${included.length} of ${relevantLines} ingredient lines with usable weights and profiles.` +
      (yieldRange ? '' : ' Values use the measured ingredient mixture by weight because cooked yield is missing.'),
    sources: [...new Set([task.source, ...included.map(line => profiles.get(line.known.id).source)].filter(Boolean))] };
}

export function localEstimate(task, profiles) {
  for (const stored of [task.ruleResult, task.baseline]) {
    if (!['per_serving', 'per_100g'].includes(stored?.basis) || !plausibleEstimate(stored.values, stored.basis)) continue;
    const published = stored.method === 'source_recipe_nutrition';
    return { method: published ? 'publisher_nutrition' : 'rules', basis: stored.basis,
      values: valuesFor(stored.values), confidence: published ? 0.65 : stored.method === 'published_estimate' ? 0.35 : 0.75,
      note: stored.assumptions?.join(' ') || 'Nutrition calculated by the existing rules.',
      sources: [stored.source ?? task.source].filter(Boolean) };
  }
  const partial = fromIngredients(task, profiles);
  if (partial?.confidence >= 0.25) return partial;
  const published = task.record.estimate;
  const servings = task.record.servings;
  if (Number.isFinite(servings) && servings > 0 && plausibleEstimate(published?.totals, 'per_serving')) {
    return { method: 'source_dataset_estimate', basis: 'per_serving', values: valuesFor(published.totals, servings),
      confidence: 0.2, note: 'Used the source dataset’s batch estimate and declared serving count. Ingredient coverage may be incomplete.',
      sources: [task.source].filter(Boolean) };
  }
  return partial;
}

export function comparableEstimate(peer) {
  return { ...peer, method: 'comparable_recipe', confidence: Math.min(peer.confidence, 0.15),
    note: `Used another published version of the dish as a proxy. ${peer.note}` };
}

export function dishReference(task, search, profiles) {
  const name = task.name.replace(/\b(?:spicy|style|easy|delicious|simple|recipe)\b/gi, ' ');
  const references = search(name, 5).map(match => profiles.get(match.id));
  const profile = [...references, profiles.get('fdc:168878')].find(item => plausibleEstimate(item?.values, 'per_100g'));
  if (!profile) throw new Error('No usable nutrition reference for an estimate');
  return { method: 'reference_proxy', basis: 'per_100g', values: valuesFor(profile.values), confidence: 0,
    note: `Insufficient recipe evidence. Used ${profile.name} as a reference proxy.`, sources: [profile.source] };
}

export function modelEstimate(proposal, decision, candidate) {
  if (!proposal?.values) return null;
  const basis = typeof proposal.basis === 'string' ? proposal.basis :
    proposal.basis.kind === 'yieldGrams' ? 'per_100g' : 'per_serving';
  const values = candidate?.values ?? proposal.values;
  if (!plausibleEstimate(values, basis)) return null;
  const confidence = decision?.plan
    ? Math.min(proposal.confidence, decision.plan.modelReview.verification)
    : Math.min(proposal.confidence, proposal.sources?.length ? 0.89 : 0.69);
  return { method: 'deepseek', basis, values: valuesFor(values), confidence, modelConfidence: proposal.confidence,
    note: proposal.note, sources: proposal.sources ?? [] };
}
