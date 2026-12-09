import { readFileSync, writeFileSync } from 'node:fs';
import { BrowserEngine } from './src/browser.mjs';
import { extractFromJson } from './src/extract.mjs';

const outletsFile = process.argv[2] ?? 'dist/swiggy-outlets.json';
const limit = Number(process.argv[3] ?? 3);
const outFile = process.argv[4] ?? 'dist/swiggy-score.json';
const registry = JSON.parse(readFileSync(outletsFile, 'utf8'));

const browser = new BrowserEngine({ browserName: 'edge', timeoutMs: 45000, scroll: false });
await browser.init();

const report = {};
for (const [brand, outlets] of Object.entries(registry)) {
  const scored = [];
  for (const outlet of outlets.slice(0, limit)) {
    const url = `https://www.swiggy.com/menu/${outlet.id}`;
    const rendered = await browser.fetch(url);
    const captures = rendered.captures.filter(capture => /\/dapi\/menu\//.test(capture.url));
    const items = captures.flatMap(capture => extractFromJson(capture.data, capture.url));
    const unique = new Map(items.map(item => [item.external_id ?? `${item.name}|${item.section}`, item]));
    const rows = [...unique.values()];
    const kcal = rows.filter(row => row.nutrition?.kcal != null);
    const full = rows.filter(row => row.nutrition?.protein_g != null
      && row.nutrition?.carbs_g != null && row.nutrition?.fat_g != null);
    const entry = {
      id: outlet.id, name: outlet.name, area: outlet.area, city: outlet.city,
      finalUrl: rendered.finalUrl, status: rendered.status, challenge: rendered.challenge,
      items: rows.length, kcal: kcal.length, fullMacros: full.length,
    };
    scored.push(entry);
    console.log(`${brand}\t${outlet.id}\t${outlet.name}\t${outlet.city}\titems=${rows.length}\tkcal=${kcal.length}\tfull=${full.length}\t${rendered.challenge ?? 'ok'}`);
  }
  scored.sort((a, b) => b.fullMacros - a.fullMacros || b.kcal - a.kcal || b.items - a.items);
  report[brand] = scored;
}

writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(`\nwrote ${outFile}`);
await browser.close();
