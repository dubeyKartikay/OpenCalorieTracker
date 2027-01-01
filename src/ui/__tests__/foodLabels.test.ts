import { describe, expect, it } from 'vitest';
import { SqlitePackAdapter } from '../../catalog/sqlitePackAdapter';
import { foodRecordSchema } from '../../domain';
import { buildFixturePack, meta, resources } from '../../storage/__tests__/fixtures';
import { foodPackSource, foodRowLabel, foodSource, packPrompt } from '../foodLabels';
import { decimalSeparator, energy, formatDraftNumber, parseDecimalInput } from '../format';

const food = foodRecordSchema.parse({
  id: 'example', name: 'Pierogi', category: 'Polish · Main Dish', source_pack_id: 'european',
  prep_state: 'prepared', basis: 'per_100g', provenance_kind: 'database',
  nutrients: { kcal: 100, protein_g: 1, carbs_g: 15, fat_g: 4 },
});

describe('food result labels', () => {
  const scope = resources();

  it.each(['indian-restaurants', 'all-in-one'])('distinguishes both McChicken guides in %s', async id => {
    const db = scope.open();
    const burger = {
      ...food, name: 'McChicken Burger', category: 'Menu', basis: 'per_serving' as const, serving_g: 173,
    };
    await buildFixturePack(db, meta(id), [
      { food: { ...burger, id: 'mcdonalds-cprl-mcchicken-burger', brand: "McDonald's India (CPRL)", nutrients: { ...food.nutrients, kcal: 400.8 } } },
      { food: { ...burger, id: 'mcdonalds-hrpl-mcchicken-burger', brand: "McDonald's India (HRPL)", nutrients: { ...food.nutrients, kcal: 396.8 } } },
    ]);
    const adapter = await SqlitePackAdapter.create(db);
    const rows = await adapter.search('mcdonalds burger', { limit: 30 });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.food.id)).size).toBe(2);
    const labels = rows.map(({ food }) => foodRowLabel(
      'Add ' + food.name, foodSource(food), food.serving_g + ' g', energy(food.nutrients.kcal), ['Lunch'],
    ));
    expect(labels).toEqual(expect.arrayContaining([
      `Add McChicken Burger, McDonald’s India · 2022 guide, 173 g, ${energy(401)}, In Lunch`,
      `Add McChicken Burger, McDonald’s India · 2025 guide, 173 g, ${energy(397)}, In Lunch`,
    ]));
  });

  it('keeps live Open Food Facts attribution in draft and confirmed food details without an installed pack', () => {
    const live = { ...food, source_pack_id: 'open-food-facts-live' };
    for (const label of ['Open Food Facts', live.source_pack_id, undefined]) {
      expect(foodPackSource(live, label)).toBe('Open Food Facts · ODbL-1.0');
    }
  });

  it('uses the cuisine, custom brand or saved meal without exposing a pack ID', () => {
    expect(foodSource(food)).toBe('Polish');
    expect(foodSource({ ...food, category: 'IFCT 2017 · Fruits' })).toBe('Fruits');
    expect(foodSource({ ...food, source_pack_id: null, brand: 'Local Bakery' })).toBe('Local Bakery');
    expect(foodSource({ ...food, source_pack_id: null, id: 'meal:123' })).toBe('Saved meal');
    const custom = { ...food, id: 'mcdonalds-cprl-item', brand: "McDonald's India (CPRL)" };
    expect(foodSource(custom)).toBe(custom.brand);
    expect(foodSource({ ...custom, source_pack_id: 'all-in-one', id: 'other-menu' })).toBe(custom.brand);
    expect(foodSource({ ...food, category: null }, 'european')).toBe('');
    expect(foodSource({ ...food, category: null }, 'Local recipes')).toBe('Local recipes');
    expect(foodSource({ ...food, category: null, source_pack_id: 'all-in-one' }, 'All-in-One (World + India)')).toBe('All foods');
  });

  it('distinguishes an empty library from packs switched off', () => {
    expect(packPrompt([])?.action).toBe('Download food packs');
    expect(packPrompt([{ enabled: false }])?.action).toBe('Enable a food pack');
    expect(packPrompt([{ enabled: false }, { enabled: true }])).toBeNull();
  });

  it('displays a local decimal separator while preserving unfinished keypad input', () => {
    expect(formatDraftNumber('72.', 'pl-PL')).toBe('72,');
    expect(formatDraftNumber('72.50', 'pl-PL')).toBe('72,50');
    expect(formatDraftNumber('1245.0', 'de-DE')).toBe('1.245,0');
    expect(parseDecimalInput('72,5', decimalSeparator('pl-PL'))).toBe(72.5);
    expect(parseDecimalInput('72.5', ',')).toBe(72.5);
    expect(parseDecimalInput('7,2,5', ',')).toBeNaN();
  });
});
