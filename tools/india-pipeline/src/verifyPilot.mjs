import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validatePack } from '../../pack-builder/src/index.ts';

const [output, expectedFile] = process.argv.slice(2);
if (!output || !expectedFile) throw new Error('Usage: verifyPilot.mjs <output directory> <expected dishes JSON>');
const expected = JSON.parse(readFileSync(expectedFile, 'utf8'));
const expectedIds = expected.map(dish => dish.dishId);
assert.equal(new Set(expectedIds).size, expectedIds.length, 'Duplicate dish IDs in the benchmark');
const target = expected.filter(dish => dish.included).map(dish => dish.dishId).sort();
const packPath = join(output, 'india.octpack.sqlite');
const validation = validatePack(packPath);
assert.ok(validation.valid, validation.errors.join('\n'));
const pack = new DatabaseSync(packPath, { readOnly: true });
const audit = new DatabaseSync(join(output, 'india-build.sqlite'), { readOnly: true });
try {
  assert.deepEqual(audit.prepare('PRAGMA foreign_key_check').all(), []);
  const sample = audit.prepare('SELECT id FROM dishes').all().map(dish => dish.id).sort();
  assert.deepEqual(sample, expectedIds.sort(), 'Benchmark sample differs from the audited sample');
  const rows = new Map(audit.prepare(`
    SELECT v.id, v.dish_id, r.method, json_extract(r.result, '$.source') source FROM recipe_variants v
    JOIN recipe_results r ON r.recipe_id=v.id
  `).all().map(row => [row.id, row]));
  const methods = {};
  const dishIds = [];
  for (const food of pack.prepare('SELECT id FROM foods').all()) {
    const row = rows.get(food.id);
    assert.ok(row?.source, `Missing source evidence for ${food.id}`);
    dishIds.push(row.dish_id);
    methods[row.method] = (methods[row.method] ?? 0) + 1;
  }
  assert.deepEqual(dishIds.sort(), target, 'Pack contains a missing, extra, or duplicate dish');
  console.log(JSON.stringify({ sample: sample.length, exported: dishIds.length,
    excluded: expected.filter(dish => !dish.included).map(dish => dish.name), methods }, null, 2));
} finally {
  audit.close();
  pack.close();
}
