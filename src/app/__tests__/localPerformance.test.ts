import { expect, it } from 'vitest';
import { FoodSourceRegistry } from '../../catalog';
import { DiaryRepo, GoalsRepo, LibraryRepo, PacksRepo } from '../../storage';
import { entry, food, resources } from '../../storage/__tests__/fixtures';
import { AppController, shiftDate } from '../controller';

const dbs = resources();

// Opt in so shared CI load cannot make the functional suite flaky.
it.runIf(process.env.OCT_BENCH === '1')('local controller interactions finish within 100 ms', async () => {
  const userDb = await dbs.user();
  const diary = new DiaryRepo(userDb);
  const app = new AppController({ userDb, diary, catalog: new FoodSourceRegistry(userDb),
    goals: new GoalsRepo(userDb), library: new LibraryRepo(userDb), packs: new PacksRepo(userDb) });
  const end = '2026-11-23';
  await app.installPack(dbs.open('assets/packs/usda-fdc-starter.octpack.sqlite', true), 'starter', 100);
  await userDb.withTransactionAsync(async tx => {
    const repo = new DiaryRepo(tx);
    const library = new LibraryRepo(tx);
    for (let i = 0; i < 125; i++) {
      await library.upsertCustomFood(food({
        id: 'rice-' + i, name: 'Rice dish ' + i, provenance_kind: 'user', source_pack_id: null,
      }));
    }
    for (let i = 0; i < 365; i++) {
      const date = shiftDate(end, -i);
      await repo.setDayCompleteness(date, 'complete');
      for (let j = 0; j < 12; j++) await repo.writeSnapshot(entry({ date, occurred_at: date + 'T12:00:00Z' }));
    }
  });
  expect((await app.progress(365, end)).completeDays).toBe(365);
  expect((await app.search('rice', { limit: 16 })).yours).toHaveLength(16);
  let flipUnit = false;
  const cases = {
    day: () => app.day(end),
    week: () => app.getWeekSummary(end),
    historyWeek: () => app.historyWeek(end),
    calendar: () => app.getCalendarSummary(shiftDate(end, -41), end),
    month: () => app.progress(30, end),
    year: () => app.progress(365, end),
    search: () => app.search('oats', { limit: 16 }),
    broadSearch: () => app.search('rice', { limit: 16 }),
    preferences: () => app.updatePreferences({ weightUnit: (flipUnit = !flipUnit) ? 'lb' : 'kg' }),
    water: async () => { await app.addWater(250, end); await app.getDailyWater(end); await app.undo(); },
    breakfast: async () => {
      await app.confirmToMeals({ food: entry().food, quantity: { unit: 'g', amount: 100 },
        date: end, meals: ['Breakfast'] });
      await app.day(end);
      await app.undo();
    },
    log: async () => {
      await app.confirm({ food: entry().food, quantity: { unit: 'g', amount: 100 },
        date: end, meal: 'Lunch', idempotencyKey: 'benchmark' });
      await app.day(end);
      await app.undo();
    },
  };
  for (const [name, run] of Object.entries(cases)) {
    const times = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      await run();
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const median = (times[9]! + times[10]!) / 2;
    console.log(name, 'ms median', median.toFixed(2), 'p95', times[18]!.toFixed(2), 'max', times[19]!.toFixed(2));
    expect.soft(times[19], name).toBeLessThan(name === 'breakfast' ? 50 : 100);
  }
  await app.close();
}, 30_000);
