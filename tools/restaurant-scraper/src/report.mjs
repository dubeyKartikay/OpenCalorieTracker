import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runItems } from './db.mjs';

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function formatNumber(value, digits = 1) {
  return value === null || value === undefined ? '—' : Number(value).toFixed(digits).replace(/\.0$/, '');
}

export async function writeExports({ db, runId, outDir, summary }) {
  const items = runItems(db, runId);
  const sources = db.prepare(`
    SELECT s.*, b.name AS brand_name FROM sources s
    JOIN brands b ON b.id = s.brand_id
    WHERE s.run_id = ? ORDER BY b.name, s.url
  `).all(runId);

  const jsonl = items.map(item => JSON.stringify({
    brand_id: item.brand_id,
    brand: summary.find(row => row.id === item.brand_id)?.name ?? item.brand_id,
    city: item.city,
    outlet: item.outlet,
    platform: item.platform,
    section: item.section,
    name: item.name,
    description: item.description,
    price: item.price,
    serving_description: item.serving_description,
    serving_grams: item.serving_grams,
    kcal: item.kcal,
    protein_g: item.protein_g,
    carbs_g: item.carbs_g,
    sugar_g: item.sugar_g,
    added_sugar_g: item.added_sugar_g,
    fat_g: item.fat_g,
    sat_fat_g: item.sat_fat_g,
    trans_fat_g: item.trans_fat_g,
    fibre_g: item.fibre_g,
    sodium_mg: item.sodium_mg,
    cholesterol_mg: item.cholesterol_mg,
    allergens: item.allergens_json ? JSON.parse(item.allergens_json) : null,
    kcal_source: item.kcal_source,
    basis: item.basis,
    provenance: item.provenance,
    confidence: item.confidence,
    flags: item.flags_json ? JSON.parse(item.flags_json) : [],
    source_url: item.source_url,
    fetched_at: item.fetched_at,
  })).join('\n');

  const header = [
    'brand_id', 'brand', 'city', 'outlet', 'platform', 'section', 'name', 'price',
    'serving_description', 'serving_grams', 'kcal', 'protein_g', 'carbs_g', 'sugar_g',
    'added_sugar_g', 'fat_g', 'sat_fat_g', 'trans_fat_g', 'fibre_g', 'sodium_mg',
    'cholesterol_mg', 'kcal_source', 'basis', 'confidence', 'flags', 'description', 'source_url',
  ];
  const csv = [
    header.join(','),
    ...items.map(item => [
      item.brand_id, summary.find(row => row.id === item.brand_id)?.name ?? '', item.city, item.outlet,
      item.platform, item.section, item.name, item.price, item.serving_description, item.serving_grams,
      item.kcal, item.protein_g, item.carbs_g, item.sugar_g, item.added_sugar_g, item.fat_g,
      item.sat_fat_g, item.trans_fat_g, item.fibre_g, item.sodium_mg, item.cholesterol_mg,
      item.kcal_source, item.basis, item.confidence, item.flags_json, item.description, item.source_url,
    ].map(csvEscape).join(',')),
  ].join('\n');

  const withNutrition = items.filter(item => item.kcal !== null);
  const fullMacros = items.filter(item => item.kcal !== null && item.protein_g !== null
    && item.carbs_g !== null && item.fat_g !== null);
  const mismatches = withNutrition.filter(item => (item.flags_json ?? '').includes('atwater_mismatch'));

  const lines = [
    `# Aggregator scrape report`,
    '',
    `Run ${runId} · ${new Date().toISOString()}`,
    '',
    `- Sources: **${sources.length}**`,
    `- Items: **${items.length}**`,
    `- Items with kcal: **${withNutrition.length}**`,
    `- Items with full macros: **${fullMacros.length}**`,
    `- Atwater mismatches: **${mismatches.length}**`,
    '',
    '## Coverage by brand',
    '',
    '| Brand | Sources | OK | Items | With kcal | Full macros |',
    '|---|---:|---:|---:|---:|---:|',
    ...summary.map(row => `| ${row.name} | ${row.sources} | ${row.sources_ok} | ${row.items} | ${row.nutrition_items} | ${row.full_macro_items} |`),
    '',
    '## Sources',
    '',
    '| Brand | Engine | Status | Challenge | Items | With kcal | URL |',
    '|---|---|---|---|---:|---:|---|',
    ...sources.map(row => `| ${row.brand_name} | ${row.engine ?? ''} | ${row.status} | ${row.challenge ?? ''} | ${row.item_count} | ${row.nutrition_count} | ${row.url} |`),
    '',
    '## Review queue',
    '',
    'Items with a kcal value and an Atwater mismatch, or with kcal but no macros. Verify these before import.',
    '',
    '| Brand | Item | kcal | Protein | Carbs | Fat | Flags |',
    '|---|---|---:|---:|---:|---:|---|',
    ...withNutrition
      .filter(item => (item.flags_json ?? '').includes('atwater_mismatch') || item.protein_g === null)
      .slice(0, 200)
      .map(item => `| ${summary.find(row => row.id === item.brand_id)?.name ?? item.brand_id} | ${item.name.replace(/\|/g, '/')} | ${formatNumber(item.kcal)} | ${formatNumber(item.protein_g)} | ${formatNumber(item.carbs_g)} | ${formatNumber(item.fat_g)} | ${item.flags_json ?? ''} |`),
    '',
  ];

  await writeFile(resolve(outDir, 'items.jsonl'), jsonl);
  await writeFile(resolve(outDir, 'review.csv'), csv);
  await writeFile(resolve(outDir, 'summary.json'), JSON.stringify({ runId, summary, sources, totals: {
    sources: sources.length, items: items.length, withKcal: withNutrition.length, fullMacros: fullMacros.length,
    atwaterMismatches: mismatches.length,
  } }, null, 2));
  await writeFile(resolve(outDir, 'report.md'), lines.join('\n'));
}
