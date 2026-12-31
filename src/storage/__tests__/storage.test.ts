import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { calculateBatchServing, generateId, nutrientKeys, sumNutrients } from '../../domain';
import { number } from '../../ui/format';
import type { HealthSyncRecord, OfflinePhotoDraft, MealTemplate, WaterLog } from '../../domain';
import { exportBundle, restoreBundle } from '../exportImport';
import { migrateDatabase, USER_SCHEMA_VERSION } from '../migrations';
import { DiaryRepo } from '../repos/diaryRepo';
import { GoalsRepo } from '../repos/goalsRepo';
import { LibraryRepo } from '../repos/libraryRepo';
import { PacksRepo } from '../repos/packsRepo';
import { WaterRepo } from '../repos/waterRepo';
import { HealthSyncRepo } from '../repos/healthSyncRepo';
import { PhotoDraftRepo } from '../repos/photoDraftRepo';
import { at, entry, food, meta, resources } from './fixtures';

const scope = resources();
const water = (overrides: Partial<WaterLog> = {}): WaterLog => ({
  id: generateId(), date: '2026-11-23', occurred_at: at, amount_ml: 250, ...overrides,
});
const healthRecord = (overrides: Partial<HealthSyncRecord> = {}): HealthSyncRecord => ({
  entry_id: generateId(), platform: 'apple_health', external_record_id: 'external:1', synced_at: at, status: 'synced', ...overrides,
});
const photoDraft = (overrides: Partial<OfflinePhotoDraft> = {}): OfflinePhotoDraft => ({
  id: generateId(), date: '2026-11-23', meal: 'Lunch', note: 'Review later',
  image_data_url: 'data:image/jpeg;base64,aGVsbG8=', created_at: at, ...overrides,
});

describe('real user SQLite migrations and transaction isolation', () => {
  it('migrates only once, enables foreign keys and enforces checks', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const snapshot = await diary.confirmEntry(entry());
    await migrateDatabase(db);
    expect(await diary.getEntry(snapshot.id)).toEqual(snapshot);
    expect(await db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: USER_SCHEMA_VERSION });
    expect(await db.getFirstAsync('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
    await expect(db.runAsync('INSERT INTO diary_days VALUES(?,?,?)', '2026-01-01', 'invalid', at)).rejects.toThrow();
    await expect(db.runAsync('INSERT INTO user_food_units VALUES(?,?,?,?)', 'rice', 'cup', null, null)).rejects.toThrow();
  });
  it('rejects future migrations without changing their version', async () => {
    const db = scope.open();
    const future = USER_SCHEMA_VERSION + 1;
    await db.execAsync(`PRAGMA user_version=${future}`);
    await expect(migrateDatabase(db)).rejects.toThrow('Unsupported');
    expect(await db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: future });
  });
  it('upgrades a persisted v1 database to v5 while preserving historical data', async () => {
    const path = join(await scope.directory(), 'user.db');
    const v1 = scope.open(path);
    // Run only the frozen first migration to build a real pre-upgrade user.db.
    const firstMigration = readFileSync('src/storage/migrations.ts', 'utf8').match(/String\.raw`([^`]+)`/)![1]!;
    await v1.execAsync(firstMigration);
    await v1.execAsync('PRAGMA user_version=1');
    const snapshot = await new DiaryRepo(v1).confirmEntry(entry());
    await new LibraryRepo(v1).upsertCustomFood(food({ id: 'v1-custom' }));
    await v1.runAsync('INSERT INTO preferences VALUES(?,?,?)', 'theme', '"dark"', at);
    expect(await v1.getFirstAsync("SELECT name FROM sqlite_master WHERE name='water_logs'")).toBeNull();
    await v1.closeAsync();

    const upgraded = scope.open(path);
    await migrateDatabase(upgraded);
    await migrateDatabase(upgraded);
    expect(await upgraded.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: USER_SCHEMA_VERSION });
    expect(await new DiaryRepo(upgraded).getEntry(snapshot.id)).toEqual(snapshot);
    expect(await new DiaryRepo(upgraded).listDailyTotals(snapshot.date, snapshot.date))
      .toEqual([{ date: snapshot.date, ...sumNutrients([snapshot]) }]);
    expect(await new LibraryRepo(upgraded).getCustomFood('v1-custom')).toEqual(food({ id: 'v1-custom' }));
    expect(await upgraded.getFirstAsync('SELECT value_json FROM preferences WHERE key=?', 'theme')).toEqual({ value_json: '"dark"' });
    const log = water();
    await new WaterRepo(upgraded).addWaterLog(log);
    expect(await new WaterRepo(upgraded).listWaterLogs()).toEqual([log]);
    expect(await new HealthSyncRepo(upgraded).listRecords()).toEqual([]);
    expect(await new PhotoDraftRepo(upgraded).listDrafts()).toEqual([]);
    expect(await upgraded.getAllAsync("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('water_logs_date','offline_photo_drafts_created') ORDER BY name"))
      .toEqual([{ name: 'offline_photo_drafts_created' }, { name: 'water_logs_date' }]);
  });
  it('keeps daily totals consistent through partial recipes, drafts, moves, rollback and replace', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const start = '2026-11-23';
    const end = '2026-11-24';
    const read = () => diary.listDailyTotals(start, end);
    const draft = await diary.upsertDraft(entry());
    expect(await read()).toEqual([]);
    const first = await diary.confirmEntry(draft.id);
    const second = await diary.confirmEntry(entry({
      nutrients: { ...first.nutrients, fiber_g: 2 },
      unknown_nutrient_counts: { ...sumNutrients([]).unknownCount, fiber_g: 3, sugar_g: 2 },
    }));
    const original = [{ date: start, ...sumNutrients([first, second]) }];
    expect(await read()).toEqual(original);
    const backup = await exportBundle(db);
    await diary.moveEntry(first.id, end);
    expect(await read()).toEqual([{ date: start, ...sumNutrients([second]) }, { date: end, ...sumNutrients([first]) }]);
    await expect(db.withTransactionAsync(async tx => {
      await new DiaryRepo(tx).deleteEntry(second.id);
      throw new Error('cancel');
    })).rejects.toThrow('cancel');
    expect(await read()).toHaveLength(2);
    await diary.deleteEntry(second.id);
    expect(await read()).toEqual([{ date: end, ...sumNutrients([first]) }]);
    await restoreBundle(db, backup, { mode: 'replace' });
    expect(await read()).toEqual(original);
  });
  it('upgrades v4 databases containing malformed snapshots or huge kcal integers without blocking startup', async () => {
    const path = join(await scope.directory(), 'v4-edge.db');
    const v4 = scope.open(path);
    const migrationsSource = readFileSync('src/storage/migrations.ts', 'utf8');
    const rawBlocks = [...migrationsSource.matchAll(/String\.raw`([\s\S]*?)`/g)].map(m => m[1]!);
    await v4.execAsync(rawBlocks[0]!);
    await v4.execAsync(rawBlocks[1]!);
    await v4.execAsync(rawBlocks[2]!);
    await v4.execAsync(
      'CREATE TABLE IF NOT EXISTS meal_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, meal_json TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT)',
    );
    await v4.execAsync('PRAGMA user_version=4');
    const malformedId = generateId();
    const malformedDate = '2026-11-20';
    await v4.runAsync(
      'INSERT INTO diary_entries VALUES (?,?,?,?,?,?,?,?,?,?)',
      malformedId, 'bad-key', malformedDate, `${malformedDate}T12:00:00Z`, 'UTC', 'Lunch', 'confirmed', '{bad json', at, at,
    );
    const hugeDate = '2026-11-21';
    const hugeA = entry({ date: hugeDate, nutrients: { ...entry().nutrients, kcal: 4.7e18 } });
    const hugeB = entry({ date: hugeDate, nutrients: { ...entry().nutrients, kcal: 4.7e18 } });
    await v4.runAsync(
      'INSERT INTO diary_entries VALUES (?,?,?,?,?,?,?,?,?,?)',
      hugeA.id, hugeA.idempotency_key, hugeDate, hugeA.occurred_at, 'UTC', 'Lunch', 'confirmed', JSON.stringify(hugeA), at, at,
    );
    await v4.runAsync(
      'INSERT INTO diary_entries VALUES (?,?,?,?,?,?,?,?,?,?)',
      hugeB.id, hugeB.idempotency_key, hugeDate, hugeB.occurred_at, 'UTC', 'Dinner', 'confirmed', JSON.stringify(hugeB), at, at,
    );
    await v4.closeAsync();

    const upgraded = scope.open(path);
    await migrateDatabase(upgraded);
    expect(await upgraded.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: USER_SCHEMA_VERSION });
    // Problematic snapshot is preserved untouched in diary_entries for recovery.
    expect(await upgraded.getFirstAsync<{ snapshot_json: string }>('SELECT snapshot_json FROM diary_entries WHERE id=?', malformedId))
      .toEqual({ snapshot_json: '{bad json' });
    const totals = await new DiaryRepo(upgraded).listDailyTotals(malformedDate, hugeDate);
    expect(totals).toHaveLength(1);
    expect(totals[0]?.date).toBe(hugeDate);
    expect(totals[0]?.nutrients?.kcal).toBe(sumNutrients([hugeA, hugeB]).nutrients?.kcal);
    // Corrupt aggregate row in diary_daily_totals is isolated instead of crashing readers.
    await upgraded.runAsync('INSERT INTO diary_daily_totals VALUES(?,?)', '2026-11-22', '{corrupt');
    expect((await new DiaryRepo(upgraded).listDailyTotals(malformedDate, '2026-11-22')).map(item => item.date)).toEqual([hugeDate]);

    // Huge unknown_nutrient_counts (>= 1e20) must clamp instead of overflowing int64,
    // and negative optional nutrients must count as unknown instead of dropping the day.
    const edgeDate = '2026-11-23';
    const hugeUnknownA = entry({
      date: edgeDate,
      nutrients: { ...entry().nutrients, fiber_g: null },
      unknown_nutrient_counts: { ...sumNutrients([]).unknownCount, fiber_g: 1e20 },
    });
    const hugeUnknownB = entry({
      date: edgeDate,
      nutrients: { ...entry().nutrients, fiber_g: null },
      unknown_nutrient_counts: { ...sumNutrients([]).unknownCount, fiber_g: 1e20 },
    });
    const negativeOptional = {
      ...entry({ date: edgeDate }),
      nutrients: { ...entry().nutrients, fiber_g: -1 },
    };
    for (const row of [hugeUnknownA, hugeUnknownB, negativeOptional]) {
      await upgraded.runAsync(
        'INSERT INTO diary_entries VALUES (?,?,?,?,?,?,?,?,?,?)',
        row.id, row.idempotency_key, edgeDate, row.occurred_at, 'UTC', 'Lunch', 'confirmed', JSON.stringify(row), at, at,
      );
    }
    const [edgeTotals] = await new DiaryRepo(upgraded).listDailyTotals(edgeDate, edgeDate);
    expect(edgeTotals?.entryCount).toBe(3);
    expect(edgeTotals?.nutrients?.kcal).toBeCloseTo(390, 5);
    expect(edgeTotals?.nutrients?.fiber_g).toBeNull();
    expect(edgeTotals?.unknownCount.fiber_g).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('matches Today JS totals and Progress SQLite totals at fractional display rounding boundaries', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const date = '2026-11-25';
    const kcals = [135.7, 120.6, 174.2];
    const entries = [];
    for (const kcal of kcals) {
      entries.push(await diary.confirmEntry(entry({ date, nutrients: { ...entry().nutrients, kcal } })));
    }
    const jsTotals = sumNutrients(entries);
    const [sqlTotals] = await diary.listDailyTotals(date, date);
    expect(jsTotals.nutrients?.kcal).toBe(430.5);
    expect(sqlTotals?.nutrients?.kcal).toBe(430.5);
    expect(number(jsTotals.nutrients?.kcal)).toBe(number(sqlTotals?.nutrients?.kcal));
  });
  it('rolls back nested work and queues external writes outside a failed transaction', async () => {
    const db = await scope.user();
    const failed = db.withTransactionAsync(async (tx) => {
      await new DiaryRepo(tx).confirmEntry(entry());
      throw new Error('rollback');
    });
    const outside = new DiaryRepo(db).confirmEntry(entry({ meal: 'Dinner' }));
    await expect(failed).rejects.toThrow('rollback');
    const persisted = await outside;
    expect((await new DiaryRepo(db).getDiaryDay(persisted.date))?.entries).toEqual([persisted]);
    expect((await new LibraryRepo(db).listLearnedPortions('usda:rice'))[0]?.use_count).toBe(1);
  });
});

describe('diary commits, Undo and immutable snapshots', () => {
  it('confirms concurrent retries only once, preserves the original confirmed snapshot and learns once', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const draft = entry({ draft_state: 'draft' });
    await diary.upsertDraft(draft);
    expect((await diary.getDiaryDay(draft.date))?.completeness).toBe('none');
    const results = await Promise.all([diary.confirmEntry(draft.id), diary.confirmEntry({ ...draft, id: generateId() }), diary.confirmEntry(draft)]);
    expect(results.every((result) => result.id === draft.id)).toBe(true);
    expect((await diary.getDiaryDay(draft.date))?.entries).toEqual([results[0]]);
    expect((await diary.getDiaryDay(draft.date))?.completeness).toBe('complete');
    expect((await new LibraryRepo(db).listLearnedPortions('usda:rice'))[0]?.use_count).toBe(1);
    expect(await diary.upsertDraft({ ...draft, meal: 'Edited draft retry' })).toEqual(results[0]);
    expect(await diary.confirmEntry({ ...draft, meal: 'Edited confirm retry' })).toEqual(results[0]);
  });
  it('rejects a conflicting operation ID and reconciles a retry of a draft under a new ID', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const saved = await diary.confirmEntry(entry());
    const draft = await diary.upsertDraft(entry({ draft_state: 'draft' }));
    await expect(diary.confirmEntry({ ...draft, id: saved.id })).rejects.toThrow('different operation');
    expect(await diary.getEntry(saved.id)).toEqual(saved);
    expect(await diary.getEntry(draft.id)).toEqual(draft);
    const result = await diary.confirmEntryWithStatus({ ...draft, id: generateId() });
    expect(result).toEqual({ changed: true, entry: { ...draft, draft_state: 'confirmed' } });
    expect((await new LibraryRepo(db).listLearnedPortions('usda:rice'))[0]?.use_count).toBe(2);
  });
  it('marks any day with confirmed entries complete and reverts to none when emptied', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const saved = await diary.confirmEntry(entry());
    expect((await diary.getDiaryDay('2026-11-23'))?.completeness).toBe('complete');
    await diary.deleteEntry(saved.id);
    expect((await diary.getDiaryDay('2026-11-23'))?.completeness).toBe('none');
  });
  it('deletes with a full Undo payload and restores without learning twice', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const snapshot = await diary.confirmEntry(entry({ unknown_nutrient_counts: Object.fromEntries(nutrientKeys.map((key) => [key, key === 'fiber_g' ? 2 : 0])) as NonNullable<ReturnType<typeof entry>['unknown_nutrient_counts']> }));
    expect(await diary.deleteEntry(snapshot.id)).toEqual(snapshot);
    expect(await diary.getEntry(snapshot.id)).toBeNull();
    expect(await diary.restoreEntry(snapshot)).toEqual(snapshot);
    expect(await diary.restoreEntry(snapshot)).toEqual(snapshot);
    expect((await new LibraryRepo(db).listLearnedPortions('usda:rice'))[0]?.use_count).toBe(1);
    expect(await diary.deleteEntry(generateId())).toBeNull();
  });
  it('updates and moves indexed fields together with the JSON snapshot', async () => {
    const diary = new DiaryRepo(await scope.user());
    const snapshot = await diary.confirmEntry(entry());
    await diary.updateEntry({ ...snapshot, meal: 'Snack', quantity: { amount: 50, unit: 'g' } });
    const moved = await diary.moveEntry(snapshot.id, '2026-11-24', 'Breakfast');
    expect(moved).toMatchObject({ date: '2026-11-24', meal: 'Breakfast', quantity: { amount: 50 } });
    expect((await diary.getDiaryDay(snapshot.date))?.entries).toEqual([]);
    expect((await diary.listDiaryDays('2026-11-24', '2026-11-24'))[0]?.entries).toEqual([moved]);
    await expect(diary.moveEntry(snapshot.id, 'not-a-date')).rejects.toThrow();
  });
  it('rejects malformed snapshots before writing', async () => {
    const diary = new DiaryRepo(await scope.user());
    await expect(diary.confirmEntry(entry({ nutrients: { ...food().nutrients, kcal: -1 } }))).rejects.toThrow();
    expect(await diary.listDiaryDays()).toEqual([]);
  });
  it('lists diary days across open/single-sided bounds, empty stored days, mixed draft/confirmed states and validates bounds', async () => {
    const diary = new DiaryRepo(await scope.user());
    await diary.setDayCompleteness('2026-11-20', 'none');
    const draftOnly = await diary.upsertDraft(entry({ date: '2026-11-21', occurred_at: '2026-11-21T08:00:00Z', draft_state: 'draft' }));
    const mixedDraft = await diary.upsertDraft(entry({ date: '2026-11-22', occurred_at: '2026-11-22T09:00:00Z', draft_state: 'draft' }));
    const mixedConfirmed = await diary.confirmEntry(entry({ date: '2026-11-22', occurred_at: '2026-11-22T08:00:00Z' }));
    const laterConfirmed = await diary.confirmEntry(entry({ date: '2026-11-24', occurred_at: '2026-11-24T12:00:00Z' }));

    const all = await diary.listDiaryDays();
    expect(all.map(day => ({ date: day.date, completeness: day.completeness, ids: day.entries.map(item => item.id) }))).toEqual([
      { date: '2026-11-20', completeness: 'none', ids: [] },
      { date: '2026-11-21', completeness: 'none', ids: [draftOnly.id] },
      { date: '2026-11-22', completeness: 'complete', ids: [mixedConfirmed.id, mixedDraft.id] },
      { date: '2026-11-24', completeness: 'complete', ids: [laterConfirmed.id] },
    ]);

    expect((await diary.listDiaryDays('2026-11-22')).map(day => day.date)).toEqual(['2026-11-22', '2026-11-24']);
    expect((await diary.listDiaryDays(undefined, '2026-11-21')).map(day => day.date)).toEqual(['2026-11-20', '2026-11-21']);
    await expect(diary.listDiaryDays('')).rejects.toThrow();
    await expect(diary.listDiaryDays(undefined, '')).rejects.toThrow();
  });
});

describe('library, recipes, goals and installed packs', () => {
  it('keeps old cooked batches and diary snapshots isolated from recipe edits', async () => {
    const db = await scope.user();
    const library = new LibraryRepo(db);
    const original: MealTemplate = { id: generateId(), name: 'Dal', version: 1, ingredients: [{ food: food(), quantity: { amount: 200, unit: 'g' } }], cooked_weight_g: 400, servings_count: 2, notes: null, pinned: false, use_count: 0, last_used_at: null };
    await library.upsertMealTemplate(original);
    const batch = { id: generateId(), recipe_id: original.id, recipe_version: 1, created_at: at, ingredients: original.ingredients, cooked_weight_g: 400, servings_count: 2, notes: null };
    await library.upsertRecipeBatch(batch);
    const snapshot = await new DiaryRepo(db).confirmEntry(entry());
    const before = calculateBatchServing(batch, 100);
    const edited = await library.upsertMealTemplate({ ...original, version: 2, cooked_weight_g: 500, ingredients: [{ food: food({ name: 'Changed' }), quantity: { amount: 500, unit: 'g' } }] });
    expect(edited.version).toBe(2);
    expect(await library.getRecipeBatch(batch.id)).toEqual(batch);
    expect(calculateBatchServing((await library.getRecipeBatch(batch.id))!, 100)).toEqual(before);
    expect(await new DiaryRepo(db).getEntry(snapshot.id)).toEqual(snapshot);
    await library.deleteMealTemplate(original.id);
    expect(await library.listMealTemplates()).toEqual([]);
    expect(await library.listRecipeBatches(original.id)).toEqual([batch]);
  });
  it('deduplicates concurrent Health imports using external source id', async () => {
    const goals = new GoalsRepo(await scope.user());
    const item = { id: generateId(), measured_at: at, date: '2026-11-23', weight_kg: 70, source: 'health' as const, external_source_id: 'health:123' };
    const results = await Promise.all([goals.recordWeighIn(item), goals.recordWeighIn({ ...item, id: generateId(), weight_kg: 90 })]);
    expect(results[1]).toEqual(results[0]);
    expect(await goals.listWeighIns()).toEqual([item]);
    await goals.recordWeighIn({ ...item, id: generateId(), source: 'manual', external_source_id: null });
    expect(await goals.listWeighIns('2026-11-23', '2026-11-23')).toHaveLength(2);
    expect(await goals.listWeighIns('2026-11-24')).toEqual([]);
  });
  it('stores custom foods, barcode overrides, units, saved meals and learned frequency', async () => {
    const library = new LibraryRepo(await scope.user());
    const custom = food({ id: generateId(), source_pack_id: null, provenance_kind: 'user' });
    await library.upsertCustomFood(custom, { rawCode: '036000291452' });
    await library.upsertCustomFood({ ...custom, name: 'Changed rice' });
    const { normalizeBarcode } = await import('../../domain');
    expect((await library.findCustomFoodByBarcode(normalizeBarcode('036000291452')))?.name).toBe('Changed rice');
    await library.upsertCustomFood(custom, null);
    expect(await library.findCustomFoodByBarcode(normalizeBarcode('036000291452'))).toBeNull();
    await library.upsertUserFoodUnit(custom.id, { label: 'bowl', grams: 150, ml: null });
    await library.upsertUserFoodUnit(custom.id, { label: 'bowl', grams: 180, ml: null });
    expect(await library.listUserFoodUnits(custom.id)).toEqual([{ label: 'bowl', grams: 180, ml: null }]);
    await library.deleteUserFoodUnit(custom.id, 'bowl');
    expect(await library.listUserFoodUnits(custom.id)).toEqual([]);
    const meal = { id: generateId(), name: 'Rice meal', version: 1, cooked_weight_g: null, servings_count: null, notes: null, ingredients: [{ food: custom, quantity: { amount: 100, unit: 'g' } }], pinned: true, use_count: 0, last_used_at: null };
    await library.upsertMealTemplate(meal);
    expect(await library.listMealTemplates()).toEqual([meal]);
    expect(await library.getMealTemplate(meal.id)).toEqual(meal);
    await library.deleteMealTemplate(meal.id);
    await library.recordLearnedPortion(custom.id, { amount: 100, unit: 'g' }, '2026-11-21T00:00:00Z');
    await library.recordLearnedPortion(custom.id, { amount: 150, unit: 'g' }, '2026-11-22T00:00:00Z');
    await library.recordLearnedPortion(custom.id, { amount: 100, unit: 'g' }, '2026-11-21T00:00:00Z');
    expect((await library.listLearnedPortions(custom.id)).map((portion) => portion.amount)).toEqual([100, 150]);
    await library.deleteLearnedPortion(custom.id, { amount: 100, unit: 'g' });
    expect((await library.listLearnedPortions(custom.id))[0]?.amount).toBe(150);
    await library.deleteCustomFood(custom.id);
    expect(await library.listCustomFoods()).toEqual([]);
  });
  it('registers, enables, reprioritizes and removes installed packs', async () => {
    const packs = new PacksRepo(await scope.user());
    await packs.registerPack(meta(), '/packs/usda.octpack.sqlite');
    await packs.registerPack(meta('home'), '/packs/home.octpack.sqlite', { priority: 10 });
    await packs.setPackEnabled('usda', false);
    await packs.setPackPriority('usda', 5);
    expect((await packs.listInstalledPacks())[0]).toMatchObject({ pack_id: 'usda', enabled: false, priority: 5, meta: meta() });
    await packs.removePack('usda');
    expect(await packs.listInstalledPacks()).toHaveLength(1);
  });
});

describe('water, health sync and offline photo repositories', () => {
  it('adds, lists, totals and deletes water logs with an Undo payload', async () => {
    const repo = new WaterRepo(await scope.user());
    const first = water({ occurred_at: '2026-11-23T07:00:00Z', amount_ml: 125.5 });
    const second = water({ occurred_at: '2026-11-23T08:00:00Z' });
    const nextDay = water({ date: '2026-11-24', occurred_at: '2026-11-24T07:00:00Z' });
    expect(await repo.getDailyWaterMl(first.date)).toBe(0);
    expect(await repo.addWaterLog(second)).toEqual(second);
    await repo.addWaterLog(nextDay);
    await repo.addWaterLog(first);
    expect(await repo.listWaterLogs()).toEqual([first, second, nextDay]);
    expect(await repo.listWaterLogs(first.date)).toEqual([first, second]);
    expect(await repo.listWaterLogs('2026-11-25')).toEqual([]);
    expect(await repo.getDailyWaterMl(first.date)).toBe(375.5);
    expect(await repo.deleteWaterLog(first.id)).toEqual(first);
    expect(await repo.getDailyWaterMl(first.date)).toBe(250);
    expect(await repo.deleteWaterLog(first.id)).toBeNull();
    await repo.addWaterLog(first);
    expect(await repo.getDailyWaterMl(first.date)).toBe(375.5);
  });

  it('rejects invalid water values and dates without writing', async () => {
    const db = await scope.user();
    const repo = new WaterRepo(db);
    for (const amount_ml of [0, -1, NaN, Infinity]) await expect(repo.addWaterLog(water({ amount_ml }))).rejects.toThrow();
    await expect(repo.addWaterLog(water({ occurred_at: 'invalid' }))).rejects.toThrow();
    await expect(repo.listWaterLogs('invalid')).rejects.toThrow();
    await expect(repo.getDailyWaterMl('invalid')).rejects.toThrow();
    await expect(db.runAsync('INSERT INTO water_logs VALUES(?,?,?,?)', generateId(), '2026-11-23', at, 0)).rejects.toThrow();
    expect(await repo.listWaterLogs()).toEqual([]);
  });

  it('upserts, filters and deletes health sync records independently of diary rows', async () => {
    const repo = new HealthSyncRepo(await scope.user());
    const apple = healthRecord();
    const connect = healthRecord({ platform: 'health_connect', external_record_id: 'connect:1' });
    expect(await repo.getRecord(apple.entry_id)).toBeNull();
    await repo.upsertRecord(apple);
    await repo.upsertRecord(connect);
    expect(await repo.getRecord(apple.entry_id)).toEqual(apple);
    expect(await repo.listRecords()).toHaveLength(2);
    expect(await repo.listRecords('apple_health')).toEqual([apple]);
    expect(await repo.listRecords('health_connect')).toEqual([connect]);
    const deleted: HealthSyncRecord = { ...apple, external_record_id: 'apple:updated', synced_at: '2026-11-24T00:00:00Z', status: 'deleted' };
    await repo.upsertRecord(deleted);
    expect(await repo.getRecord(apple.entry_id)).toEqual(deleted);
    expect(await repo.listRecords()).toHaveLength(2);
    await repo.deleteRecord(apple.entry_id);
    await repo.deleteRecord(apple.entry_id);
    expect(await repo.getRecord(apple.entry_id)).toBeNull();
    await expect(repo.upsertRecord(healthRecord({ external_record_id: '' }))).rejects.toThrow();
    expect(await repo.listRecords()).toEqual([connect]);
  });

  it('saves, updates, orders and deletes offline photo drafts with their full image payload', async () => {
    const repo = new PhotoDraftRepo(await scope.user());
    const first = photoDraft();
    const latest = photoDraft({ created_at: '2026-11-24T00:00:00Z' });
    expect(await repo.getDraft(first.id)).toBeNull();
    expect(await repo.saveDraft(first)).toEqual(first);
    await repo.saveDraft(latest);
    const edited = { ...first, meal: ' Dinner ', note: 'Edited', image_data_url: 'data:image/png;base64,dXBkYXRlZA==' };
    expect(await repo.saveDraft(edited)).toEqual({ ...edited, meal: 'Dinner' });
    const normalized = { ...edited, meal: 'Dinner' };
    expect(await repo.getDraft(first.id)).toEqual(normalized);
    expect(await repo.listDrafts()).toEqual([latest, normalized]);
    expect(await repo.deleteDraft(first.id)).toEqual(normalized);
    expect(await repo.deleteDraft(first.id)).toBeNull();
    expect(await repo.getDraft(first.id)).toBeNull();
    await expect(repo.saveDraft(photoDraft({ image_data_url: '' }))).rejects.toThrow();
    await expect(repo.saveDraft(photoDraft({ meal: ' ' }))).rejects.toThrow();
    const missingNote = photoDraft();
    Reflect.deleteProperty(missingNote, 'note');
    expect((await repo.saveDraft(missingNote)).note).toBe('');
  });
});

describe('validated atomic export/restore', () => {
  it('round-trips every backup collection and meal version exactly', async () => {
    const db = await scope.user();
    const library = new LibraryRepo(db);
    const meal: MealTemplate = { id: generateId(), name: 'Rice', version: 7, ingredients: [{ food: food(), quantity: { amount: 200, unit: 'g' } }], cooked_weight_g: 300, servings_count: 2, notes: 'Frozen', pinned: false, use_count: 0, last_used_at: null };
    await library.upsertMealTemplate(meal);
    await library.upsertRecipeBatch({ id: generateId(), recipe_id: meal.id, recipe_version: 6, created_at: at, ingredients: meal.ingredients, cooked_weight_g: 320, servings_count: 2, notes: null });
    await library.upsertCustomFood(food({ id: 'custom', source_pack_id: null, provenance_kind: 'user' }));
    await new DiaryRepo(db).confirmEntry(entry());
    await new GoalsRepo(db).upsertGoalPeriod({ id: generateId(), effective_from_date: '2026-11-01', mode: 'maintain', target_kcal: 2000, protein_g: null, carbs_g: null, fat_g: null, fiber_g: null });
    await new GoalsRepo(db).recordWeighIn({ id: generateId(), measured_at: at, date: '2026-11-23', weight_kg: 70, source: 'health', external_source_id: 'health:1' });
    await new PacksRepo(db).registerPack(meta(), '/private/path');
    await new WaterRepo(db).addWaterLog(water());
    const bundle = await exportBundle(db, at);
    const fresh = await scope.user();
    await restoreBundle(fresh, JSON.parse(JSON.stringify(bundle)), { mode: 'replace' });
    expect(await exportBundle(fresh, at)).toEqual(bundle);
    expect((await new PacksRepo(fresh).listInstalledPacks())[0]).toMatchObject({ enabled: false, file_path: '' });
    await restoreBundle(fresh, bundle, { mode: 'merge' });
    expect(await exportBundle(fresh, at)).toEqual(bundle);
  });
  it('rejects malformed bundles before replace deletes anything', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const snapshot = await diary.confirmEntry(entry());
    const bundle = await exportBundle(db, at);
    await expect(restoreBundle(db, { ...bundle, schema_version: 1 }, { mode: 'replace' })).rejects.toThrow();
    expect(await diary.getEntry(snapshot.id)).toEqual(snapshot);
  });
  it('rolls back all deletes and inserts when SQLite fails midway through restore', async () => {
    const db = await scope.user();
    await new DiaryRepo(db).confirmEntry(entry());
    const before = await exportBundle(db, at);
    const incoming = { ...before, custom_foods: [food({ id: 'reject-me' })] };
    await db.execAsync("CREATE TRIGGER reject_custom BEFORE INSERT ON custom_foods WHEN new.id='reject-me' BEGIN SELECT RAISE(ABORT,'forced failure'); END;");
    await expect(restoreBundle(db, incoming, { mode: 'replace' })).rejects.toThrow('forced failure');
    expect(await exportBundle(db, at)).toEqual(before);
  });
  it('deduplicates merge on id and idempotency key, retaining local snapshots', async () => {
    const db = await scope.user();
    const diary = new DiaryRepo(db);
    const original = await diary.confirmEntry(entry());
    const bundle = await exportBundle(db, at);
    const incoming = { ...bundle, diary_days: [{ ...bundle.diary_days[0]!, entries: [{ ...original, id: generateId(), meal: 'Retry' }, { ...original, idempotency_key: generateId(), meal: 'Same id' }] }] };
    await restoreBundle(db, incoming, { mode: 'merge' });
    expect((await diary.getDiaryDay(original.date))?.entries).toEqual([original]);
  });
  it('restores a backup without water_logs and clears device-local records on replace', async () => {
    const db = await scope.user();
    const snapshot = await new DiaryRepo(db).confirmEntry(entry());
    const bundle = await exportBundle(db, at);
    const legacy: Record<string, unknown> = { ...bundle };
    delete legacy.water_logs;
    await new WaterRepo(db).addWaterLog(water());
    await new HealthSyncRepo(db).upsertRecord(healthRecord({ entry_id: snapshot.id }));
    await new PhotoDraftRepo(db).saveDraft(photoDraft());
    await restoreBundle(db, JSON.parse(JSON.stringify(legacy)), { mode: 'replace' });
    expect(await new DiaryRepo(db).getEntry(snapshot.id)).toEqual(snapshot);
    expect(await new WaterRepo(db).listWaterLogs()).toEqual([]);
    expect(await new HealthSyncRepo(db).listRecords()).toEqual([]);
    expect(await new PhotoDraftRepo(db).listDrafts()).toEqual([]);
    expect(await exportBundle(db, at)).toEqual(bundle);
  });

  it('includes water in backups, excludes device-local data, and merges water idempotently', async () => {
    const db = await scope.user();
    const local = water();
    const sync = healthRecord();
    const draft = photoDraft();
    await new WaterRepo(db).addWaterLog(local);
    await new HealthSyncRepo(db).upsertRecord(sync);
    await new PhotoDraftRepo(db).saveDraft(draft);
    const bundle = await exportBundle(db, at);
    expect(bundle.water_logs).toEqual([local]);
    expect(bundle).not.toHaveProperty('health_sync_records');
    expect(bundle).not.toHaveProperty('offline_photo_drafts');
    expect(JSON.stringify(bundle)).not.toContain(draft.image_data_url);
    const extra = water({ occurred_at: '2026-11-23T16:00:00Z', amount_ml: 500 });
    const incoming = { ...bundle, water_logs: [{ ...local, amount_ml: 999 }, extra] };
    await restoreBundle(db, JSON.parse(JSON.stringify(incoming)), { mode: 'merge' });
    await restoreBundle(db, incoming, { mode: 'merge' });
    expect(await new WaterRepo(db).listWaterLogs()).toEqual([local, extra]);
    expect(await new WaterRepo(db).getDailyWaterMl(local.date)).toBe(750);
    expect(await new HealthSyncRepo(db).listRecords()).toEqual([sync]);
    expect(await new PhotoDraftRepo(db).listDrafts()).toEqual([draft]);
    await restoreBundle(db, bundle, { mode: 'replace' });
    expect(await exportBundle(db, at)).toEqual(bundle);
    expect(await new HealthSyncRepo(db).listRecords()).toEqual([]);
    expect(await new PhotoDraftRepo(db).listDrafts()).toEqual([]);
  });

  it('validates water before replacing data and rolls back clearing all v2 tables on SQL failure', async () => {
    const db = await scope.user();
    const log = water();
    const sync = healthRecord();
    const draft = photoDraft();
    await new WaterRepo(db).addWaterLog(log);
    await new HealthSyncRepo(db).upsertRecord(sync);
    await new PhotoDraftRepo(db).saveDraft(draft);
    const before = await exportBundle(db, at);
    await expect(restoreBundle(db, { ...before, water_logs: [{ ...log, amount_ml: 0 }] }, { mode: 'replace' })).rejects.toThrow();
    expect(await new WaterRepo(db).listWaterLogs()).toEqual([log]);
    await db.execAsync("CREATE TRIGGER reject_water BEFORE INSERT ON water_logs BEGIN SELECT RAISE(ABORT,'forced water failure'); END;");
    await expect(restoreBundle(db, before, { mode: 'replace' })).rejects.toThrow('forced water failure');
    expect(await exportBundle(db, at)).toEqual(before);
    expect(await new HealthSyncRepo(db).listRecords()).toEqual([sync]);
    expect(await new PhotoDraftRepo(db).listDrafts()).toEqual([draft]);
  });

  it('prevents duplicate goal dates on merge and round-trips saved meals, personal units, learned portions, and barcode links', async () => {
    const db = await scope.user();
    const library = new LibraryRepo(db);
    const goals = new GoalsRepo(db);
    const customFood = food({ id: 'custom-barcoded', source_pack_id: null, provenance_kind: 'user' });
    await library.upsertCustomFood(customFood, { rawCode: '4006381333931', symbology: 'ean_13' });
    const meal = await library.upsertMealTemplate({ id: generateId(), name: 'Oats combo', version: 1, cooked_weight_g: null, servings_count: null, notes: null, ingredients: [{ food: customFood, quantity: { amount: 100, unit: 'g' } }], pinned: true, use_count: 3, last_used_at: at });
    await library.upsertUserFoodUnit('custom-barcoded', { label: 'scoop', grams: 30, ml: null });
    await library.recordLearnedPortion('custom-barcoded', { amount: 2, unit: 'scoop' }, at);
    await goals.upsertGoalPeriod({ id: generateId(), effective_from_date: '2026-11-01', mode: 'maintain', target_kcal: 2100, protein_g: null, carbs_g: null, fat_g: null, fiber_g: null });

    const bundle = await exportBundle(db, at);
    const fresh = await scope.user();
    await restoreBundle(fresh, JSON.parse(JSON.stringify(bundle)), { mode: 'replace' });
    expect(await new LibraryRepo(fresh).listMealTemplates()).toEqual([meal]);
    expect(await new LibraryRepo(fresh).listUserFoodUnits('custom-barcoded')).toEqual([{ label: 'scoop', grams: 30, ml: null }]);
    expect(await new LibraryRepo(fresh).listLearnedPortions('custom-barcoded')).toHaveLength(1);
    expect((await new LibraryRepo(fresh).findCustomFoodByBarcode({ rawCode: '4006381333931', symbology: 'ean_13', gtin14: '04006381333931' }))?.id).toBe('custom-barcoded');

    // Merging a goal with a different ID on the same effective date keeps the local goal cleanly
    const conflictingBundle = {
      ...bundle,
      goal_periods: [{ id: generateId(), effective_from_date: '2026-11-01', mode: 'lose' as const, target_kcal: 1700, protein_g: null, carbs_g: null, fat_g: null, fiber_g: null }],
    };
    await restoreBundle(fresh, conflictingBundle, { mode: 'merge' });
    const mergedGoals = await new GoalsRepo(fresh).listGoalPeriods();
    expect(mergedGoals).toHaveLength(1);
    expect(mergedGoals[0]?.target_kcal).toBe(2100);
  });

  it('migrates legacy v3 databases (recipes + saved_meals) to v4 meal_templates without losing data', async () => {
    const db = scope.open(':memory:');
    await db.execAsync(`
      CREATE TABLE diary_days (date TEXT PRIMARY KEY, completeness TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE diary_entries (id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE NOT NULL, date TEXT NOT NULL, occurred_at TEXT NOT NULL, time_zone TEXT NOT NULL, meal TEXT NOT NULL, draft_state TEXT NOT NULL, snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE custom_foods (id TEXT PRIMARY KEY, name TEXT NOT NULL, brand TEXT, food_json TEXT NOT NULL, barcode_raw TEXT, barcode_symbology TEXT, barcode_gtin14 TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE recipes (id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL, recipe_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE recipe_batches (id TEXT PRIMARY KEY, recipe_id TEXT NOT NULL, recipe_version INTEGER NOT NULL, created_at TEXT NOT NULL, batch_json TEXT NOT NULL);
      CREATE TABLE saved_meals (id TEXT PRIMARY KEY, name TEXT NOT NULL, meal_json TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT);
      CREATE TABLE user_food_units (food_key TEXT NOT NULL, label TEXT NOT NULL, grams REAL, ml REAL, PRIMARY KEY(food_key,label));
      CREATE TABLE learned_portions (food_key TEXT NOT NULL, unit TEXT NOT NULL, amount REAL NOT NULL, use_count INTEGER NOT NULL DEFAULT 1, last_used_at TEXT NOT NULL, PRIMARY KEY(food_key,unit,amount));
      CREATE TABLE goal_periods (id TEXT PRIMARY KEY, effective_from_date TEXT NOT NULL, goal_json TEXT NOT NULL);
      CREATE UNIQUE INDEX goal_periods_date ON goal_periods(effective_from_date);
      CREATE TABLE weigh_ins (id TEXT PRIMARY KEY, date TEXT NOT NULL, measured_at TEXT NOT NULL, source TEXT NOT NULL, external_source_id TEXT UNIQUE, weigh_in_json TEXT NOT NULL);
      CREATE TABLE installed_packs (pack_id TEXT PRIMARY KEY, file_path TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 100, meta_json TEXT NOT NULL, installed_at TEXT NOT NULL);
      CREATE TABLE preferences (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE water_logs (id TEXT PRIMARY KEY, date TEXT NOT NULL, occurred_at TEXT NOT NULL, amount_ml REAL NOT NULL);
      CREATE TABLE health_sync_records (entry_id TEXT PRIMARY KEY, platform TEXT NOT NULL, external_record_id TEXT NOT NULL, synced_at TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE offline_photo_drafts (id TEXT PRIMARY KEY, date TEXT NOT NULL, meal TEXT NOT NULL, note TEXT NOT NULL, image_data_url TEXT NOT NULL, created_at TEXT NOT NULL);
      PRAGMA user_version = 3;
    `);
    const recipeId = generateId();
    const savedMealId = generateId();
    const item = { food: food(), quantity: { amount: 100, unit: 'g' } };
    await db.runAsync(
      'INSERT INTO recipes VALUES(?,?,?,?,?)',
      recipeId,
      'Legacy Dal',
      2,
      JSON.stringify({ id: recipeId, name: 'Legacy Dal', version: 2, ingredients: [item], cooked_weight_g: 400, servings_count: 2, notes: 'Mom recipe' }),
      at,
    );
    await db.runAsync(
      'INSERT INTO saved_meals VALUES(?,?,?,?,?,?)',
      savedMealId,
      'Quick Oats',
      JSON.stringify({ id: savedMealId, name: 'Quick Oats', items: [item], pinned: true, use_count: 4, last_used_at: at }),
      1,
      4,
      at,
    );
    // Also seed a colliding saved_meal sharing recipeId and legacy recipe:<id> units/portions.
    await db.runAsync(
      'INSERT INTO saved_meals VALUES(?,?,?,?,?,?)',
      recipeId,
      'Colliding Saved Meal',
      JSON.stringify({ id: recipeId, name: 'Colliding Saved Meal', items: [item], pinned: false, use_count: 1, last_used_at: at }),
      0,
      1,
      at,
    );
    await db.runAsync('INSERT INTO user_food_units VALUES(?,?,?,?)', `recipe:${recipeId}`, 'bowl', 250, null);
    await db.runAsync('INSERT INTO learned_portions VALUES(?,?,?,?,?)', `recipe:${recipeId}`, 'bowl', 1, 3, at);

    await migrateDatabase(db);
    const version = (await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))!.user_version;
    expect(version).toBe(USER_SCHEMA_VERSION);
    const lib = new LibraryRepo(db);
    const templates = await lib.listMealTemplates();
    expect(templates).toHaveLength(3);
    expect(templates.find(t => t.id === recipeId)).toMatchObject({ name: 'Legacy Dal', version: 2, cooked_weight_g: 400, servings_count: 2, notes: 'Mom recipe' });
    expect(templates.find(t => t.id === savedMealId)).toMatchObject({ name: 'Quick Oats', version: 1, pinned: true, use_count: 4, last_used_at: at });
    expect(templates.some(t => t.name === 'Colliding Saved Meal' && t.id !== recipeId)).toBe(true);
    expect(await lib.listUserFoodUnits(`meal:${recipeId}`)).toEqual([{ label: 'bowl', grams: 250, ml: null }]);
    expect(await lib.listLearnedPortions(`meal:${recipeId}`)).toHaveLength(1);
  });

  it('restores legacy v1 JSON exports by converting recipes and saved_meals into meal_templates', async () => {
    const db = await scope.user();
    const recipeId = generateId();
    const savedMealId = generateId();
    const item = { food: food(), quantity: { amount: 100, unit: 'g' } };
    const v1Backup = {
      schema_version: 1,
      exported_at: at,
      diary_days: [],
      custom_foods: [],
      recipes: [{ id: recipeId, name: 'V1 Curry', version: 3, ingredients: [item], cooked_weight_g: 500, servings_count: 2, notes: null }],
      saved_meals: [
        { id: savedMealId, name: 'V1 Shake', items: [item], pinned: true, use_count: 2, last_used_at: at },
        { id: recipeId, name: 'V1 Colliding Meal', items: [item], pinned: false, use_count: 1, last_used_at: at },
      ],
      user_food_units: [{ food_key: `recipe:${recipeId}`, label: 'bowl', grams: 220, ml: null }],
      learned_portions: [{ food_key: `recipe:${recipeId}`, unit: 'bowl', amount: 1, use_count: 2, last_used_at: at }],
      recipe_batches: [],
      goal_periods: [],
      weigh_ins: [],
      packs: [],
      water_logs: [],
    };
    await restoreBundle(db, v1Backup, { mode: 'replace' });
    const lib = new LibraryRepo(db);
    const templates = await lib.listMealTemplates();
    expect(templates).toHaveLength(3);
    expect(templates.find(t => t.id === savedMealId)?.pinned).toBe(true);
    expect(templates.find(t => t.id === recipeId)?.version).toBe(3);
    expect(templates.some(t => t.name === 'V1 Colliding Meal' && t.id !== recipeId)).toBe(true);
    expect(await lib.listUserFoodUnits(`meal:${recipeId}`)).toEqual([{ label: 'bowl', grams: 220, ml: null }]);
    expect(await lib.listLearnedPortions(`meal:${recipeId}`)).toHaveLength(1);
  });
});
