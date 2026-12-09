import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

function normalize(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

function score(row) {
  const macros = [row.protein_g, row.carbs_g, row.fat_g].filter(value => value !== null && value !== undefined).length;
  const platform = { swiggy: 4, magicpin: 3, uengage: 2 }[row.platform] ?? 0;
  const confidence = { high: 5, medium: 2, low: 0 }[row.confidence] ?? 0;
  const allergens = row.allergens ? 2 : 0;
  return macros * 10 + platform + confidence + allergens;
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function main() {
  const dir = resolve(process.argv[2] ?? 'dist/full');
  const rows = (await readFile(resolve(dir, 'items.jsonl'), 'utf8'))
    .split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const groups = new Map();
  for (const row of rows) {
    if (row.kcal === null || row.kcal === undefined) continue;
    const key = [row.brand_id, normalize(row.name), normalize(row.serving_description ?? '')].join('|');
    const entry = groups.get(key);
    if (!entry) {
      groups.set(key, { best: row, outlets: new Set([row.outlet].filter(Boolean)), cities: new Set([row.city].filter(Boolean)), variants: 1 });
    } else {
      entry.variants += 1;
      if (row.outlet) entry.outlets.add(row.outlet);
      if (row.city) entry.cities.add(row.city);
      if (score(row) > score(entry.best)) entry.best = row;
    }
  }

  const catalog = [...groups.values()].map(({ best, outlets, cities, variants }) => ({
    ...best,
    outlets: [...outlets],
    cities: [...cities],
    variants,
  })).sort((a, b) => a.brand_id.localeCompare(b.brand_id) || a.name.localeCompare(b.name));

  const header = [
    'brand_id', 'brand', 'name', 'serving_description', 'serving_grams', 'kcal', 'protein_g',
    'carbs_g', 'fat_g', 'sugar_g', 'added_sugar_g', 'fibre_g', 'sodium_mg', 'confidence',
    'variants', 'cities', 'outlets', 'source_url', 'fetched_at',
  ];
  const csv = [
    header.join(','),
    ...catalog.map(row => [
      row.brand_id, row.brand, row.name, row.serving_description, row.serving_grams, row.kcal,
      row.protein_g, row.carbs_g, row.fat_g, row.sugar_g, row.added_sugar_g, row.fibre_g,
      row.sodium_mg, row.confidence, row.variants, (row.cities ?? []).join('; '),
      (row.outlets ?? []).join('; '), row.source_url, row.fetched_at,
    ].map(csvEscape).join(',')),
  ].join('\n');

  const byBrand = {};
  for (const row of catalog) {
    byBrand[row.brand_id] ??= { items: 0, fullMacros: 0, highConfidence: 0 };
    byBrand[row.brand_id].items += 1;
    if ([row.protein_g, row.carbs_g, row.fat_g].every(value => value !== null && value !== undefined)) {
      byBrand[row.brand_id].fullMacros += 1;
    }
    if (row.confidence === 'high') byBrand[row.brand_id].highConfidence += 1;
  }

  await writeFile(resolve(dir, 'catalog.jsonl'), catalog.map(row => JSON.stringify(row)).join('\n'));
  await writeFile(resolve(dir, 'catalog.csv'), csv);
  await writeFile(resolve(dir, 'catalog-summary.json'), JSON.stringify({
    sourceItems: rows.length,
    catalogItems: catalog.length,
    brands: byBrand,
  }, null, 2));
  console.log(JSON.stringify({ sourceItems: rows.length, catalogItems: catalog.length, brands: Object.keys(byBrand).length }, null, 2));
}

main().catch(error => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
