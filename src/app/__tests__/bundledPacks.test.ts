import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FoodSourceRegistry } from '../../catalog';
import { DiaryRepo, GoalsRepo, HealthSyncRepo, LibraryRepo, migrateDatabase, PacksRepo, PhotoDraftRepo, WaterRepo } from '../../storage';
import { createNodeSqliteDriver } from '../../storage/nodeDriver';
import { DEFAULT_BUNDLED_PACKS, DEPRECATED_STARTER_PACK_ID } from '../bundledPacks';
import { AppController } from '../controller';

const PRODUCTION_PACKS = [
  { packId: 'india-curated', path: resolve('assets/packs/india-curated.octpack.sqlite'), priority: 100, minFoods: 29000 },
  { packId: 'indian-restaurants', path: resolve('assets/packs/indian-restaurants.octpack.sqlite'), priority: 200, minFoods: 3000 },
  { packId: 'world-dishes', path: resolve('assets/packs/world-dishes.octpack.sqlite'), priority: 300, minFoods: 100000 },
] as const;

describe('thin app bundled pack policy & production pack compatibility', () => {
  const controllers: AppController[] = [];

  afterEach(async () => {
    while (controllers.length) {
      await controllers.pop()!.close();
    }
  });

  async function createApp() {
    const userDb = createNodeSqliteDriver(':memory:');
    await migrateDatabase(userDb);
    const app = new AppController({
      userDb,
      catalog: new FoodSourceRegistry(userDb),
      diary: new DiaryRepo(userDb),
      library: new LibraryRepo(userDb),
      goals: new GoalsRepo(userDb),
      packs: new PacksRepo(userDb),
      water: new WaterRepo(userDb),
      healthSync: new HealthSyncRepo(userDb),
      photoDrafts: new PhotoDraftRepo(userDb),
      resolveBundledPack: async () => null,
    });
    controllers.push(app);
    return app;
  }

  it('ships with zero default bundled packs and drops legacy starter pack on replace restore', async () => {
    expect(DEFAULT_BUNDLED_PACKS).toEqual([]);
    const app = await createApp();

    const legacyBackup = JSON.stringify({
      schema_version: 2,
      exported_at: new Date().toISOString(),
      diary_days: [],
      custom_foods: [],
      meals: [],
      recipe_batches: [],
      goal_periods: [],
      weigh_ins: [],
      packs: [
        {
          pack_id: DEPRECATED_STARTER_PACK_ID,
          name: 'USDA FoodData Central Starter',
          version: '2026.11.0',
          kind: 'reference',
          region: 'US',
          license: 'CC0-1.0',
          attribution_text: 'USDA',
          attribution_url: 'https://fdc.nal.usda.gov/',
          schema_version: 1,
        },
      ],
      water_logs: [],
      user_food_units: [],
      custom_food_barcodes: [],
    });

    const outcome = await app.restoreJson(legacyBackup, 'replace');
    expect(outcome.packErrors).toEqual([]);
    expect(await app.listPacks()).toEqual([]);
  });

  it('validates, mounts, and searches all 3 production packs when present locally', async () => {
    if (!PRODUCTION_PACKS.every(pack => existsSync(pack.path))) return;
    const app = await createApp();
    for (const pack of PRODUCTION_PACKS) {
      await app.installPack(createNodeSqliteDriver(pack.path, { readOnly: true }), pack.path, pack.priority);
    }

    const listed = await app.listPacks();
    expect(listed.map(p => p.pack_id)).toEqual(['india-curated', 'indian-restaurants', 'world-dishes']);
    expect(listed.every(p => p.mounted && p.enabled)).toBe(true);
    for (const pack of PRODUCTION_PACKS) {
      expect(listed.find(p => p.pack_id === pack.packId)?.foodCount).toBeGreaterThan(pack.minFoods);
    }

    const indiaHit = await app.search('palak paneer', { limit: 10 });
    expect(indiaHit.database[0]?.food.source_pack_id).toBe('india-curated');

    const restaurantHit = await app.search('mcspicy', { limit: 10 });
    expect(restaurantHit.database.some(item => item.food.source_pack_id === 'indian-restaurants')).toBe(true);

    const worldHit = await app.search('carbonara', { limit: 10 });
    expect(worldHit.database.some(item => item.food.source_pack_id === 'world-dishes')).toBe(true);
  });
});
