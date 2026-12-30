import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { calculateNutrition, generateId, nutrientKeys, sumNutrients } from '../../domain';
import { at, buildFixturePack, entry, food, meta, resources } from '../../storage/__tests__/fixtures';
import { exportBundle, restoreBundle } from '../../storage/exportImport';
import { DiaryRepo } from '../../storage/repos/diaryRepo';
import { LibraryRepo } from '../../storage/repos/libraryRepo';
import { PacksRepo } from '../../storage/repos/packsRepo';
import { matchTier, rankCandidates } from '../ranker';
import { FoodSourceRegistry } from '../registry';
import { SqlitePackAdapter, validatePackDatabase } from '../sqlitePackAdapter';
import type { SearchCandidate } from '../types';
import { UserLibraryAdapter } from '../userLibraryAdapter';

const scope = resources();
const candidate = (overrides: Partial<SearchCandidate> = {}): SearchCandidate => ({ food: food(), bucket: 'database', sourceLabel: 'USDA', packPriority: 100, matchTier: 0, prepStateMatch: false, withinPackRank: 0, matchedAlias: null, ...overrides });

describe('Slice 1 backend using real read-only pack files and persistent user.db', () => {
  it('batches Library reads by pack while keeping live units, pin order and missing-pack snapshots', async () => {
    const user = await scope.user();
    const pack = scope.open();
    const catalog = new FoodSourceRegistry(user);
    const foods = Array.from({ length: 24 }, (_, i) => food({ id: String(i), source_id: String(i), name: 'Rice ' + i }));
    await buildFixturePack(pack, meta(), foods.map(record => ({ food: record })));
    await catalog.mountPack('usda', pack);
    const cup = { label: 'cup', grams: 180, ml: null };
    await new LibraryRepo(user).upsertUserFoodUnit('usda:3', cup);
    const packReads = vi.spyOn(pack, 'getAllAsync');
    const userReads = vi.spyOn(user, 'getAllAsync');
    const pin = { ...foods[3]!, name: 'Outdated name' };
    const missing = food({ source_pack_id: 'removed' });
    const results = await catalog.resolveLibraryFoods([], [], [pin], [...foods, missing]);
    expect(results).toHaveLength(25);
    expect(results[0]).toEqual({ ...foods[3], units: [cup] });
    expect(results.at(-1)).toEqual(missing);
    expect(packReads).toHaveBeenCalledTimes(2);
    expect(userReads).toHaveBeenCalledTimes(1);
  });

  it('searches, portions, confirms once, reopens, exports/restores, imports another pack and preserves history', async () => {
    const directory = await scope.directory();
    const pack1Path = join(directory, 'usda.octpack.sqlite');
    const pack2Path = join(directory, 'home.octpack.sqlite');
    const userPath = join(directory, 'user.db');
    const pack1 = scope.open(pack1Path);
    await buildFixturePack(pack1, meta(), [
      { food: food({ units: [{ label: 'bowl', grams: 150, ml: null }] }), barcodes: [{ rawCode: '04252614', symbology: 'upc_e' }] },
      { food: food({ id: 'dal-mixture', name: 'Dal and rice mixture' }), aliases: ['arhar dal curry'], barcodes: [{ rawCode: '96385074', symbology: 'ean_8' }] },
      { food: food({ id: 'wheat', name: '100% wheat chapati', nutrients: { ...food().nutrients, fiber_g: 0 } }), barcodes: [{ rawCode: '4006381333931', symbology: 'ean_13' }] },
    ]);
    await pack1.closeAsync();
    const pack2 = scope.open(pack2Path);
    await buildFixturePack(pack2, meta('home'), [
      { food: food({ id: 'home-dal', name: 'Home pigeon peas', prep_state: 'prepared' }), aliases: ['arhar dal', 'dal'], barcodes: [{ rawCode: '96385074', symbology: 'ean_8' }] },
      { food: food({ id: 'roti', name: 'Home flatbread' }), aliases: ['chapati'] },
    ]);
    await pack2.closeAsync();

    const user = await scope.user(userPath);
    const catalog = new FoodSourceRegistry(user);
    await catalog.mountPack('usda', scope.open(pack1Path, true), 100);
    await new PacksRepo(user).registerPack(meta(), pack1Path);
    const rice = (await catalog.search('rice')).database.find((item) => item.food.id === 'rice')!.food;
    expect(rice.nutrients.fiber_g).toBeNull();
    expect(rice.nutrients.sugar_g).toBe(0);
    const quantity = { amount: 1.5, unit: 'bowl' };
    const nutrients = calculateNutrition(rice, quantity);
    expect(nutrients.kcal).toBe(292.5);
    const unknownCounts = Object.fromEntries(nutrientKeys.map((key) => [key, key === 'fiber_g' ? 2 : 0])) as NonNullable<ReturnType<typeof entry>['unknown_nutrient_counts']>;
    const snapshot = entry({ food: rice, quantity, nutrients, unknown_nutrient_counts: unknownCounts });
    const diary = new DiaryRepo(user);
    await diary.upsertDraft(snapshot);
    expect(await diary.confirmEntry(snapshot)).toEqual(snapshot);
    expect(await diary.confirmEntry({ ...snapshot, id: generateId() })).toEqual(snapshot);
    expect((await diary.getDiaryDay(snapshot.date))?.completeness).toBe('complete');
    await catalog.close();
    await user.closeAsync();

    const reopened = await scope.user(userPath);
    const persisted = (await new DiaryRepo(reopened).getDiaryDay(snapshot.date))!;
    expect(persisted.entries).toEqual([snapshot]);
    expect(sumNutrients(persisted.entries).unknownCount.fiber_g).toBe(2);
    expect(sumNutrients(persisted.entries).nutrients?.fiber_g).toBeNull();
    const exported = await exportBundle(reopened, at);
    const restored = await scope.user(join(directory, 'restored.db'));
    await restoreBundle(restored, JSON.parse(JSON.stringify(exported)), { mode: 'replace' });
    expect(await exportBundle(restored, at)).toEqual(exported);

    const registry = new FoodSourceRegistry(reopened);
    await registry.mountPack('usda', scope.open(pack1Path, true), 1);
    await registry.mountPack('home', scope.open(pack2Path, true), 999);
    await new PacksRepo(reopened).registerPack(meta('home'), pack2Path, { priority: 999 });
    const local = food({ id: 'personal', name: 'Arhar dal family meal', provenance_kind: 'user', source_pack_id: null, source_id: null, source_version: null });
    await new LibraryRepo(reopened).upsertCustomFood(local);
    const search = await registry.search('arhar dal');
    expect(search.yours[0]?.food.id).toBe('personal');
    expect(search.database[0]).toMatchObject({ matchedAlias: 'arhar dal', matchTier: 0, food: { id: 'home-dal', provenance_kind: 'database', source_pack_id: 'home', source_id: 'home-dal', source_version: '2026.1' } });
    expect((await registry.search('chapati')).database[0]?.food.id).toBe('roti');
    const localSnapshot = await new DiaryRepo(reopened).confirmEntry(entry({ food: local, provenance_kind: 'user' }));
    await new LibraryRepo(reopened).upsertCustomFood({ ...local, name: 'Changed personal food', nutrients: { ...local.nutrients, kcal: 999 } });
    await registry.unmountPack('usda');
    expect(await new DiaryRepo(reopened).getEntry(snapshot.id)).toEqual(snapshot);
    expect(await new DiaryRepo(reopened).getEntry(localSnapshot.id)).toEqual(localSnapshot);
    await registry.close();
  });
});

describe('pack validation, safe FTS5 and hydration', () => {
  it('hydrates all nutrients, volume basis, aliases, units and provenance verbatim', async () => {
    const db = scope.open();
    const record = food({ name: 'Café milk', basis: 'per_100ml', serving_ml: 250, units: [{ label: 'glass', grams: null, ml: 250 }], nutrients: { ...food().nutrients, fiber_g: null, sugar_g: 0 } });
    await buildFixturePack(db, meta('home'), [{ food: record, aliases: ['coffee milk'] }]);
    const adapter = await SqlitePackAdapter.create(db);
    const hydrated = (await adapter.getById(record.id))!;
    expect(hydrated).toEqual({ ...record, source_pack_id: 'home' });
    expect((await adapter.search('coffee milk'))[0]?.matchedAlias).toBe('coffee milk');
    expect((await adapter.search('cafe'))[0]?.food.name).toBe('Café milk');
    expect(calculateNutrition(hydrated, { amount: 1, unit: 'glass' }).kcal).toBe(325);
  });
  it.each(['dal & rice (homemade)', '100% wheat', '"dal"', 'a-b', "o'brien", 'café', 'NOT OR AND NEAR', '"', '-()', '*', 'rice : ^ { } [ ]', 'rice" OR foods_fts:*'])('never throws for adversarial FTS input %s', async (query) => {
    const db = scope.open();
    await buildFixturePack(db, meta(), [{ food: food({ name: "Dal & rice (homemade) o'brien café 100% wheat a-b" }) }]);
    const adapter = await SqlitePackAdapter.create(db);
    await expect(adapter.search(query)).resolves.toBeInstanceOf(Array);
  });
  it('returns no arbitrary results for empty input and validates limit', async () => {
    const db = scope.open();
    await buildFixturePack(db, meta(), [{ food: food() }]);
    const adapter = await SqlitePackAdapter.create(db);
    expect(await adapter.search('')).toEqual([]);
    await expect(adapter.search('rice', { limit: -1 })).rejects.toThrow('limit');
  });
  it('rejects missing tables, invalid metadata, unsupported versions and a fake FTS table', async () => {
    const empty = scope.open();
    await expect(validatePackDatabase(empty)).rejects.toThrow('missing table');
    const db = scope.open();
    await buildFixturePack(db, meta(), [{ food: food() }]);
    await db.execAsync('UPDATE pack_meta SET schema_version=99');
    await expect(validatePackDatabase(db)).rejects.toThrow('Unsupported');
    await db.execAsync("UPDATE pack_meta SET schema_version=2,attribution_url='bad'");
    await expect(validatePackDatabase(db)).rejects.toThrow();
    await db.execAsync('UPDATE pack_meta SET attribution_url=NULL; DROP TABLE foods_fts; CREATE TABLE foods_fts(food_id,name,brand,aliases)');
    await expect(validatePackDatabase(db)).rejects.toThrow('FTS5');
  });
  it('opens real pack files read-only and rejects a mismatched mount id', async () => {
    const path = join(await scope.directory(), 'readonly.octpack.sqlite');
    const writer = scope.open(path);
    await buildFixturePack(writer, meta(), [{ food: food() }]);
    await writer.closeAsync();
    const reader = scope.open(path, true);
    await expect(reader.runAsync('DELETE FROM foods')).rejects.toThrow('readonly');
    const registry = new FoodSourceRegistry(await scope.user());
    await expect(registry.mountPack('wrong', reader)).rejects.toThrow('metadata');
    expect(registry.listMountedPacks()).toEqual([]);
  });
  it('resolves raw-only barcode rows with spelling variants while preserving eight-digit symbology', async () => {
    const db = scope.open();
    await buildFixturePack(db, meta(), [
      { food: food({ id: 'upce' }), barcodes: [{ rawCode: '01234558', symbology: 'UPC-E' }] },
      { food: food({ id: 'ean8' }), barcodes: [{ rawCode: '01234558', symbology: 'EAN-8' }] },
    ]);
    await db.execAsync('UPDATE food_barcodes SET gtin14=NULL');
    const adapter = await SqlitePackAdapter.create(db);
    const { normalizeBarcode } = await import('../../domain');
    expect((await adapter.lookupBarcode(normalizeBarcode('01234558', 'upc_e')))?.id).toBe('upce');
    expect((await adapter.lookupBarcode(normalizeBarcode('01234558', 'ean_8')))?.id).toBe('ean8');
  });
});

describe('corpus-independent ranking', () => {
  it('orders Yours first, then exact alias, prefix, all tokens and partial regardless of corpus score', () => {
    const candidates = [
      candidate({ food: food({ id: 'partial', name: 'Dal' }), packPriority: 1, withinPackRank: 0 }),
      candidate({ food: food({ id: 'all', name: 'Homemade arhar yellow dal' }), packPriority: 1 }),
      candidate({ food: food({ id: 'prefix', name: 'Arhar dal cooked' }), packPriority: 1 }),
      candidate({ food: food({ id: 'exact', name: 'Pigeon peas' }), matchedAlias: 'arhar dal', packPriority: 9999, withinPackRank: 9999 }),
      candidate({ food: food({ id: 'personal', name: 'Dal' }), bucket: 'yours', packPriority: 99999 }),
    ];
    expect(rankCandidates(candidates, 'arhar dal').map((item) => item.food.id)).toEqual(['personal', 'exact', 'prefix', 'all', 'partial']);
    expect(candidates[0]?.matchTier).toBe(0); // Pure: inputs stay untouched.
  });
  it('uses preparation, priority and within-pack rank in that order', () => {
    const raw = candidate({ food: food({ id: 'raw', prep_state: 'raw' }), packPriority: 1 });
    const cookedLow = candidate({ food: food({ id: 'cooked-low', prep_state: 'cooked' }), packPriority: 100, withinPackRank: 0 });
    const cookedHigh = candidate({ food: food({ id: 'cooked-high', prep_state: 'cooked' }), packPriority: 10, withinPackRank: 1 });
    const cookedFirst = candidate({ food: food({ id: 'cooked-first', prep_state: 'cooked' }), packPriority: 10, withinPackRank: 0 });
    expect(rankCandidates([raw, cookedLow, cookedHigh, cookedFirst], 'rice', 'cooked').map((item) => item.food.id)).toEqual(['cooked-first', 'cooked-high', 'cooked-low', 'raw']);
    expect(rankCandidates([raw, cookedLow], 'raw rice')[0]?.food.id).toBe('raw');
  });
  it.each([
    ['Café', 'cafe', 0], ['Arhar dal', 'ARHAR DAL', 0], ['Arhar dal cooked', 'arhar dal', 1],
    ['Yellow arhar split dal', 'arhar dal', 2], ['Dal', 'arhar dal', 3],
  ] as const)('classifies %s for %s as tier %s', (name, query, tier) => { expect(matchTier(name, query)).toBe(tier); });
});

describe('registry barcode tiers, pack controls and personal units', () => {
  it('distinguishes UPC-E from EAN-8, supports EAN-13 and uses custom override before pack priority', async () => {
    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    const p1 = scope.open();
    await buildFixturePack(p1, meta(), [
      { food: food({ id: 'upce' }), barcodes: [{ rawCode: '01234558', symbology: 'upc_e' }] },
      { food: food({ id: 'ean8' }), barcodes: [{ rawCode: '01234558', symbology: 'ean_8' }] },
      { food: food({ id: 'ean13' }), barcodes: [{ rawCode: '4006381333931', symbology: 'ean_13' }] },
    ]);
    const p2 = scope.open();
    await buildFixturePack(p2, meta('home'), [{ food: food({ id: 'home-ean13' }), barcodes: [{ rawCode: '4006381333931', symbology: 'ean_13' }] }]);
    await registry.mountPack('usda', p1, 100);
    await registry.mountPack('home', p2, 10);
    await new PacksRepo(user).registerPack(meta('home'), 'home.octpack.sqlite', { priority: 10 });
    expect((await registry.lookupBarcode('01234558', 'upc_e'))?.id).toBe('upce');
    expect((await registry.lookupBarcode('01234558', 'ean_8'))?.id).toBe('ean8');
    await expect(registry.lookupBarcode('01234558')).rejects.toThrow('ambiguous');
    expect((await registry.lookupBarcode('4006381333931'))?.id).toBe('home-ean13');
    const custom = food({ id: 'custom', source_pack_id: null, provenance_kind: 'user' });
    await new LibraryRepo(user).upsertCustomFood(custom, { rawCode: '4006381333931' });
    expect((await registry.lookupBarcode('4006381333931'))?.id).toBe('custom');
    await new LibraryRepo(user).deleteCustomFood(custom.id);
    await registry.setPackPriority('home', 1000);
    expect((await registry.lookupBarcode('4006381333931'))?.id).toBe('ean13');
    await registry.setPackEnabled('usda', false);
    expect((await registry.lookupBarcode('4006381333931'))?.id).toBe('home-ean13');
    await registry.setPackEnabled('home', false);
    expect(await registry.lookupBarcode('4006381333931')).toBeNull();
    expect((await registry.search('rice')).database).toEqual([]);
    expect((await new PacksRepo(user).listInstalledPacks())[0]).toMatchObject({ enabled: false, priority: 1000 });
    await registry.close();
  });
  it('overlays personal units on pack search, detail and barcode results without changing the source', async () => {
    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    const pack = scope.open();
    const base = food({ units: [{ label: 'bowl', grams: 150, ml: null }] });
    await buildFixturePack(pack, meta(), [{ food: base, barcodes: [{ rawCode: '4006381333931', symbology: 'ean_13' }] }]);
    await registry.mountPack('usda', pack);
    await new LibraryRepo(user).upsertUserFoodUnit('usda:rice', { label: 'bowl', grams: 200, ml: null });
    await new LibraryRepo(user).upsertUserFoodUnit('usda:rice', { label: 'katori', grams: 120, ml: null });
    for (const record of [(await registry.search('rice')).database[0]!.food, await registry.getById('usda', 'rice'), await registry.lookupBarcode('4006381333931')]) {
      expect(record?.units).toEqual([{ label: 'bowl', grams: 200, ml: null }, { label: 'katori', grams: 120, ml: null }]);
    }
    expect((await (await SqlitePackAdapter.create(pack)).getById('rice'))?.units).toEqual(base.units);
    await registry.close();
  });
  it('returns meals with and without a yield as loggable Yours items', async () => {
    const user = await scope.user();
    const library = new LibraryRepo(user);
    const ingredients = [{ food: food(), quantity: { amount: 200, unit: 'g' } }];
    const recipe = { id: generateId(), name: 'Rice recipe', version: 1, ingredients, cooked_weight_g: 300, servings_count: 2, notes: null };
    const meal = { id: generateId(), name: 'Rice meal', version: 1, ingredients, cooked_weight_g: null, servings_count: null, notes: null, pinned: false, use_count: 0, last_used_at: null };
    await library.upsertMealTemplate(recipe);
    await library.upsertMealTemplate(meal);
    await library.upsertUserFoodUnit(`meal:${recipe.id}`, { label: 'bowl', grams: 150, ml: null });
    const adapter = new UserLibraryAdapter(user);
    const results = await adapter.search('rice');
    expect(results).toHaveLength(2);
    expect(await adapter.search('rice', { exactMeals: true })).toEqual([]);
    expect(await adapter.search('rice recipe', { exactMeals: true })).toHaveLength(1);
    expect(results.every((result) => result.bucket === 'yours')).toBe(true);
    const recipeFood = (await adapter.getById(`meal:${recipe.id}`))!;
    expect(recipeFood).toMatchObject({ basis: 'per_serving', serving_g: 150, source_version: '1', nutrients: { kcal: 130, fiber_g: null } });
    expect(calculateNutrition(recipeFood, { amount: 1, unit: 'bowl' }).kcal).toBe(130);
    expect((await adapter.getById(`meal:${meal.id}`))?.nutrients.kcal).toBe(260);
  });
  it('carries partial ingredient unknown counts through recipe portions into diary snapshots', async () => {
    const user = await scope.user();
    const library = new LibraryRepo(user);
    const ingredients = [
      { food: food({ nutrients: { ...food().nutrients, fiber_g: 4 } }), quantity: { amount: 100, unit: 'g' } },
      { food: food({ id: 'unknown-fiber' }), quantity: { amount: 100, unit: 'g' } },
    ];
    const recipe = { id: generateId(), name: 'Partial fiber recipe', version: 1, ingredients, cooked_weight_g: 400, servings_count: 2, notes: null };
    await library.upsertMealTemplate(recipe);
    const adapter = new UserLibraryAdapter(user);
    const id = `meal:${recipe.id}`;
    const quantity = { amount: 100, unit: 'g' };
    const result = (await adapter.getNutritionForQuantity(id, quantity))!;
    expect(result.nutrients?.fiber_g).toBe(1);
    expect(result.unknownCount.fiber_g).toBe(1);
    const snapshot = await new DiaryRepo(user).confirmEntry(entry({ food: (await adapter.getById(id))!, quantity, nutrients: result.nutrients!, unknown_nutrient_counts: result.unknownCount, provenance_kind: 'user' }));
    expect(sumNutrients([snapshot]).unknownCount.fiber_g).toBe(1);
    expect(sumNutrients([snapshot]).nutrients?.fiber_g).toBe(1);
  });
  it('supports derived per-portion and external global units in composite recipe preview', async () => {
    const user = await scope.user();
    const library = new LibraryRepo(user);
    const ingredients = [{ food: food(), quantity: { amount: 200, unit: 'g' } }];
    const recipe = { id: generateId(), name: 'Dal batch', version: 1, ingredients, cooked_weight_g: 300, servings_count: 2, notes: null };
    await library.upsertMealTemplate(recipe);
    const adapter = new UserLibraryAdapter(user);
    const id = `meal:${recipe.id}`;
    const recipeFood = (await adapter.getById(id))!;
    expect(recipeFood.units).toEqual([{ label: 'portion', grams: 150, ml: null }]);
    expect((await adapter.getNutritionForQuantity(id, { amount: 1, unit: 'portion' }))?.nutrients?.kcal).toBe(130);
    const withGlobalUnit = await adapter.getNutritionForQuantity(
      id,
      { amount: 1, unit: 'katori' },
      [...recipeFood.units, { label: 'katori', grams: 75, ml: null }],
    );
    expect(withGlobalUnit?.nutrients?.kcal).toBe(65);
  });
  it('keeps derived recipe portion authoritative after recipe edits and preserves food-specific density order', async () => {
    const user = await scope.user();
    const library = new LibraryRepo(user);
    const ingredients = [{ food: food({ nutrients: { ...food().nutrients, kcal: 100 } }), quantity: { amount: 400, unit: 'g' } }];
    const recipeId = generateId();
    const id = `meal:${recipeId}`;
    await library.upsertMealTemplate({ id: recipeId, name: 'Stew', version: 1, ingredients, cooked_weight_g: 400, servings_count: 2, notes: null });
    // Even if a stale personal unit named `portion` exists, derived portion tracks recipe edits.
    await library.upsertUserFoodUnit(id, { label: 'portion', grams: 200, ml: null });
    await library.upsertMealTemplate({ id: recipeId, name: 'Stew', version: 2, ingredients, cooked_weight_g: 400, servings_count: 4, notes: null });
    const adapter = new UserLibraryAdapter(user);
    const staleCardUnits = [{ label: 'portion', grams: 200, ml: null }];
    const resolved = await adapter.resolveForQuantity(id, { amount: 1, unit: 'portion' }, staleCardUnits);
    expect(resolved?.food.source_version).toBe('2');
    expect(resolved?.aggregate.nutrients?.kcal).toBe(100);

    // Food-specific density takes precedence over fallback global density.
    await library.upsertUserFoodUnit(id, { label: 'ladle', grams: 100, ml: 100 });
    const globalFallback = [{ label: 'global-cup', grams: 200, ml: 100 }];
    const freshFood = (await adapter.getById(id))!;
    const mergedForUi = { ...freshFood, units: [...freshFood.units, ...globalFallback] };
    const uiKcal = calculateNutrition(mergedForUi, { amount: 100, unit: 'ml' }).kcal;
    const adapterKcal = (await adapter.getNutritionForQuantity(id, { amount: 100, unit: 'ml' }, globalFallback))?.nutrients?.kcal;
    expect(uiKcal).toBe(100);
    expect(adapterKcal).toBe(uiKcal);
  });

  it('reports hasMoreYours and hasMoreDatabase accurately as search limit steps up', async () => {
    const db = scope.open();
    const packFoods = Array.from({ length: 12 }, (_, idx) => ({
      food: food({ id: `rice-db-${String(idx + 1).padStart(2, '0')}`, name: `Steamed rice bowl ${idx + 1}` }),
    }));
    await buildFixturePack(db, meta('usda'), packFoods);

    const user = await scope.user();
    const library = new LibraryRepo(user);
    for (let idx = 1; idx <= 4; idx++) {
      await library.upsertCustomFood(
        food({
          id: `rice-user-${idx}`,
          name: `My rice prep ${idx}`,
          provenance_kind: 'user',
          source_pack_id: null,
          source_id: null,
          source_version: null,
        }),
      );
    }

    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('usda', db, 100);

    const first = await registry.search('rice', { limit: 3 });
    expect(first.yours).toHaveLength(3);
    expect(first.hasMoreYours).toBe(true);
    expect(first.database).toHaveLength(3);
    expect(first.hasMoreDatabase).toBe(true);

    const middle = await registry.search('rice', { limit: 6 });
    expect(middle.yours).toHaveLength(4);
    expect(middle.hasMoreYours).toBe(false);
    expect(middle.database).toHaveLength(6);
    expect(middle.hasMoreDatabase).toBe(true);
    expect(middle.database.slice(0, 3).map((item) => item.food.id)).toEqual(first.database.map((item) => item.food.id));

    const all = await registry.search('rice', { limit: 12 });
    expect(all.yours).toHaveLength(4);
    expect(all.hasMoreYours).toBe(false);
    expect(all.database).toHaveLength(12);
    expect(all.hasMoreDatabase).toBe(false);

    await expect(registry.search('rice', { limit: 0 })).rejects.toThrow('limit');
  });

  it('applies kind filter before ranking and truncation so saved meals are not hidden behind 50+ custom foods', async () => {
    const db = scope.open();
    await buildFixturePack(db, meta('usda'), [{ food: food({ id: 'db-rice', name: 'White rice' }) }]);

    const user = await scope.user();
    const library = new LibraryRepo(user);
    for (let idx = 1; idx <= 55; idx++) {
      await library.upsertCustomFood(
        food({
          id: `custom-rice-${String(idx).padStart(2, '0')}`,
          name: `Rice A ${String(idx).padStart(2, '0')}`,
          provenance_kind: 'user',
          source_pack_id: null,
          source_id: null,
          source_version: null,
        }),
      );
    }
    await library.upsertMealTemplate({
      id: generateId(),
      name: 'Rice Z Meal',
      version: 1,
      ingredients: [{ food: food({ id: 'ing-rice', name: 'White rice' }), quantity: { amount: 100, unit: 'g' } }],
      cooked_weight_g: 200,
      servings_count: 1,
      notes: null,
    });

    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('usda', db, 100);

    const mealsOnly = await registry.search('rice', { limit: 50, kind: 'meal' });
    expect(mealsOnly.yours.map((item) => item.food.name)).toEqual(['Rice Z Meal']);
    expect(mealsOnly.hasMoreYours).toBe(false);
    expect(mealsOnly.database).toEqual([]);
    expect(mealsOnly.hasMoreDatabase).toBe(false);

    const foodsOnly = await registry.search('rice', { limit: 50, kind: 'food' });
    expect(foodsOnly.yours).toHaveLength(50);
    expect(foodsOnly.hasMoreYours).toBe(true);
    expect(foodsOnly.yours.every((item) => !item.food.id.startsWith('meal:'))).toBe(true);
    expect(foodsOnly.database).toHaveLength(1);
  });

  it('keeps strict prefix stability across progressive limits with multi-pack exact aliases, prep states, and calorie queries', async () => {
    const pack1 = scope.open();
    const pack1Rows = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        food: food({
          id: `p1-rice-${String(idx + 1).padStart(2, '0')}`,
          name: `Rice rice rice dish ${idx + 1}`,
          prep_state: idx % 2 === 0 ? 'cooked' : 'raw',
          nutrients: { ...food().nutrients, kcal: 200 + idx * 10 },
        }),
      })),
      // Low BM25 score (long unrelated name) but exact alias match — must rank at the top even at small limits!
      {
        food: food({
          id: 'p1-exact-alias',
          name: 'Traditional fermented South Indian grain preparation with coconut and lentils',
          prep_state: 'cooked',
          nutrients: { ...food().nutrients, kcal: 250 },
        }),
        aliases: ['rice'],
      },
    ];
    await buildFixturePack(pack1, meta('pack1'), pack1Rows);

    const pack2 = scope.open();
    const pack2Rows = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        food: food({
          id: `p2-rice-${String(idx + 1).padStart(2, '0')}`,
          name: `Rice pilaf ${idx + 1}`,
          prep_state: idx % 2 === 0 ? 'raw' : 'cooked',
          nutrients: { ...food().nutrients, kcal: 205 + idx * 10 },
        }),
      })),
      {
        food: food({
          id: 'p2-exact-alias-raw',
          name: 'Unpolished heirloom mountain grain harvest special blend',
          prep_state: 'raw',
          nutrients: { ...food().nutrients, kcal: 255 },
        }),
        aliases: ['rice'],
      },
    ];
    await buildFixturePack(pack2, meta('pack2'), pack2Rows);

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('pack1', pack1, 10);
    await registry.mountPack('pack2', pack2, 20);

    const fts3 = await registry.search('rice', { limit: 3, preferredPrepState: 'cooked' });
    const fts8 = await registry.search('rice', { limit: 8, preferredPrepState: 'cooked' });
    const fts25 = await registry.search('rice', { limit: 25, preferredPrepState: 'cooked' });

    expect(fts3.database[0]?.food.id).toBe('p1-exact-alias');
    expect(fts3.database[1]?.food.id).toBe('p2-exact-alias-raw');
    expect(fts3.hasMoreDatabase).toBe(true);
    expect(fts8.hasMoreDatabase).toBe(true);
    expect(fts25.hasMoreDatabase).toBe(false);
    expect(fts8.database.slice(0, 3).map((c) => `${c.food.source_pack_id}:${c.food.id}`))
      .toEqual(fts3.database.map((c) => `${c.food.source_pack_id}:${c.food.id}`));
    expect(fts25.database.slice(0, 8).map((c) => `${c.food.source_pack_id}:${c.food.id}`))
      .toEqual(fts8.database.map((c) => `${c.food.source_pack_id}:${c.food.id}`));

    // Calorie point search prefix stability & hasMoreDatabase
    const point3 = await registry.search('250 kcal', { limit: 3 });
    const point10 = await registry.search('250 kcal', { limit: 10 });
    expect(point3.hasMoreDatabase).toBe(true);
    expect(point10.database.slice(0, 3).map((c) => `${c.food.source_pack_id}:${c.food.id}`))
      .toEqual(point3.database.map((c) => `${c.food.source_pack_id}:${c.food.id}`));

    // Calorie range search prefix stability & hasMoreDatabase
    const range4 = await registry.search('200-260 kcal', { limit: 4 });
    const range20 = await registry.search('200-260 kcal', { limit: 20 });
    expect(range4.hasMoreDatabase).toBe(true);
    expect(range20.hasMoreDatabase).toBe(false);
    expect(range20.database.slice(0, 4).map((c) => `${c.food.source_pack_id}:${c.food.id}`))
      .toEqual(range4.database.map((c) => `${c.food.source_pack_id}:${c.food.id}`));
  });

  it('isolates malformed probe rows and deduplicates duplicate FTS entries without false overflow', async () => {
    const db = scope.open();
    const validRows = Array.from({ length: 5 }, (_, idx) => ({
      food: food({ id: `valid-rice-${idx + 1}`, name: `Valid rice ${idx + 1}` }),
    }));
    await buildFixturePack(db, meta('usda'), validRows);
    // Insert a 6th row with invalid negative kcal (triggers schema parse error on hydrate).
    await db.runAsync(
      `INSERT INTO foods(id,name,brand,category,prep_state,basis,serving_g,serving_ml,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sat_fat_g,sodium_mg,calcium_mg,iron_mg,potassium_mg)
       VALUES('corrupt-rice','Valid rice 6',NULL,NULL,'cooked','per_100g',100,NULL,-50,0,0,0,NULL,0,NULL,NULL,NULL,NULL,NULL)`,
    );
    await db.runAsync(`INSERT INTO foods_fts(food_id,name,brand,aliases) VALUES('corrupt-rice','Valid rice 6','','')`);
    // Also duplicate an FTS entry for an existing valid food.
    await db.runAsync(`INSERT INTO foods_fts(food_id,name,brand,aliases) VALUES('valid-rice-1','Valid rice 1','','')`);

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('usda', db, 100);

    const res = await registry.search('valid rice', { limit: 5 });
    expect(res.database).toHaveLength(5);
    expect(new Set(res.database.map((item) => item.food.id)).size).toBe(5);
    // Corrupt 6th row and duplicate FTS row must NOT wipe out valid rows or falsely signal hasMoreDatabase.
    expect(res.hasMoreDatabase).toBe(false);
  });

  it('ignores non-string BLOB aliases while surfacing fatal food_units SQL errors in failedPackIds', async () => {
    const goodPack = scope.open();
    await buildFixturePack(goodPack, meta('good-pack'), [
      { food: food({ id: 'good-rice', name: 'Steamed rice' }) },
    ]);
    // Insert a BLOB alias — must be ignored cleanly without breaking text search.
    await goodPack.runAsync(
      `INSERT INTO food_aliases(food_id, alias, lang) VALUES('good-rice', X'DEADBEEF', 'en')`,
    );

    const brokenPack = scope.open();
    await buildFixturePack(brokenPack, meta('broken-pack'), [
      { food: food({ id: 'broken-rice', name: 'Basmati rice', nutrients: { ...food().nutrients, kcal: 130 } }) },
    ]);

    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await registry.mountPack('good-pack', goodPack, 10);
    await registry.mountPack('broken-pack', brokenPack, 20);

    // Drop food_units after mount to simulate a SQL/I/O read failure on units lookup.
    await brokenPack.execAsync('DROP TABLE food_units');

    const textRes = await registry.search('rice', { limit: 10 });
    expect(textRes.database.map((item) => item.food.id)).toEqual(['good-rice']);
    expect(textRes.failedPackIds).toEqual(['broken-pack']);

    const calorieRes = await registry.search('130 kcal', { limit: 10 });
    expect(calorieRes.database.map((item) => item.food.id)).toEqual(['good-rice']);
    expect(calorieRes.failedPackIds).toEqual(['broken-pack']);
  });

  it('keeps transitive calorie range ordering across near-tied servings when raising the limit', async () => {
    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    const kcals = [100.0000004, 100.0000008, 100.0000012, 100.0000016];
    for (let idx = 0; idx < kcals.length; idx++) {
      const packDb = scope.open();
      await buildFixturePack(packDb, meta(`cal-pack-${idx + 1}`), [
        { food: food({ id: `dish-${idx + 1}-a`, name: `Dish ${idx + 1} A`, nutrients: { ...food().nutrients, kcal: kcals[idx]! } }) },
        { food: food({ id: `dish-${idx + 1}-b`, name: `Dish ${idx + 1} B`, nutrients: { ...food().nutrients, kcal: kcals[idx]! + 0.0000002 } }) },
      ]);
      await registry.mountPack(`cal-pack-${idx + 1}`, packDb, (idx + 1) * 10);
    }

    const first4 = await registry.search('99-101 kcal', { limit: 4 });
    const first7 = await registry.search('99-101 kcal', { limit: 7 });
    expect(first4.hasMoreDatabase).toBe(true);
    expect(first7.hasMoreDatabase).toBe(true);
    expect(first7.database.slice(0, 4).map((item) => `${item.food.source_pack_id}:${item.food.id}`))
      .toEqual(first4.database.map((item) => `${item.food.source_pack_id}:${item.food.id}`));
  });

  it('merges personal units into missing-pack fallback snapshots in resolveLibraryFoods', async () => {
    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    const missingPackFood = food({
      id: 'missing-1',
      source_id: 'missing-1',
      name: 'Archived Lentils',
      source_pack_id: 'uninstalled-pack',
      provenance_kind: 'database',
    });
    await new LibraryRepo(user).upsertUserFoodUnit('uninstalled-pack:missing-1', { label: 'katori', grams: 150, ml: null });

    const resolved = await registry.resolveLibraryFoods([], [], [missingPackFood], []);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.units.some(unit => unit.label === 'katori' && unit.grams === 150)).toBe(true);
  });

  it('short-circuits search immediately when the AbortSignal is already aborted', async () => {
    const user = await scope.user();
    const registry = new FoodSourceRegistry(user);
    await new LibraryRepo(user).upsertCustomFood(food({ id: 'custom-oats', name: 'Rolled Oats' }));
    const ac = new AbortController();
    ac.abort();

    const result = await registry.search('oats', { limit: 10, signal: ac.signal });
    expect(result).toEqual({ yours: [], database: [], hasMoreYours: false, hasMoreDatabase: false });
  });
});
