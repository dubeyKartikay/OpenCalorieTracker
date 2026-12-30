import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FoodSourceRegistry } from '../../catalog';
import type { AIProvider, MealExtraction } from '../../ai';
import { calculateNutrition, calculateWeightTrend, foodRecordSchema, generateId, sumNutrients } from '../../domain';
import type { DiaryEntrySnapshot } from '../../domain';
import { APP_HEALTH_SOURCE_ID } from '../../health';
import type { ExternalNutritionPayload, ExternalWeightSample, HealthPermissionsState, HealthPlatformPort } from '../../health';
import { DiaryRepo, GoalsRepo, LibraryRepo, migrateDatabase, PacksRepo } from '../../storage';
import { createNodeSqliteDriver } from '../../storage/nodeDriver';
import { AppController, localDate } from '../controller';
import type { ControllerDependencies } from '../controller';

const DATE = '2026-11-23';
const directories: string[] = [];
const controllers = new Set<AppController>();
const food = foodRecordSchema.parse({ id: 'slice4-food', name: 'Oats', basis: 'per_100g',
  prep_state: 'raw', provenance_kind: 'user',
  nutrients: { kcal: 380, protein_g: 12, carbs_g: 60, fat_g: 8, fiber_g: null } });
const extraction: MealExtraction = { items: [{ query: 'Oats', display_name: 'Oats', prep_state: 'raw',
  amount: 100, unit: 'g', portion_certainty: 'estimated', estimate_range: { min_g: 80, max_g: 120 } }], clarifying_questions: [] };
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'oct-slice4-')); directories.push(path); return path;
}
async function open(extra: Partial<ControllerDependencies> = {}, path = join(directory(), 'user.db')) {
  const userDb = createNodeSqliteDriver(path); await migrateDatabase(userDb);
  const app = new AppController({ userDb, catalog: new FoodSourceRegistry(userDb), diary: new DiaryRepo(userDb),
    library: new LibraryRepo(userDb), goals: new GoalsRepo(userDb), packs: new PacksRepo(userDb), ...extra });
  controllers.add(app); return app;
}
async function close(app: AppController) { await app.close(); controllers.delete(app); }
function confirm(app: AppController) {
  return app.confirm({ food, quantity: { amount: 100, unit: 'g' }, meal: 'Lunch', date: DATE, idempotencyKey: generateId() });
}
async function prepareAI(app: AppController) {
  await app.saveCustomFood(food); await app.setAIConsent(true); await app.saveApiKey('sk-slice4-test');
}
async function capture(app: AppController) { return app.captureMealWithAI({ text: 'Oats', meal: 'Lunch', date: DATE }); }
function memoryHealth() {
  const records = new Map<string, ExternalNutritionPayload>();
  let permissions: HealthPermissionsState = { nutritionWrite: false, weightRead: false };
  const samples: ExternalWeightSample[] = [];
  const port: HealthPlatformPort = {
    getCapability: () => ({ available: true, platform: 'health_connect', label: 'Test Health', description: 'In-memory adapter' }),
    getPermissions: async () => ({ ...permissions }),
    requestPermissions: vi.fn(async scopes => {
      permissions = { nutritionWrite: permissions.nutritionWrite || scopes.includes('nutrition_write'),
        weightRead: permissions.weightRead || scopes.includes('weight_read') };
      return { ...permissions };
    }),
    writeNutrition: vi.fn(async (payload, existingExternalId) => {
      const externalRecordId = existingExternalId ?? generateId();
      records.set(externalRecordId, { ...payload }); return { externalRecordId };
    }),
    deleteNutrition: vi.fn(async id => { records.delete(id); }),
    readWeightSamples: vi.fn(async () => samples),
  };
  return { port, records, samples };
}
async function enableHealth(app: AppController) {
  await app.updatePreferences({ healthNutritionWriteEnabled: true, healthWeightReadEnabled: true });
  await app.requestHealthPermissions(['nutrition_write', 'weight_read']);
}
afterEach(async () => {
  for (const app of controllers) await app.close();
  controllers.clear();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('Slice 4 against real Node SQLite', () => {
  it('adds water, totals by date, undoes additions/removals and round-trips current and legacy JSON', async () => {
    const app = await open();
    const first = await app.addWater(250, DATE);
    expect(app.undoAction?.label).toBe('Added 250 ml water');
    await app.addWater(500, DATE); await app.addWater(100, '2026-11-22');
    await app.undo(); expect((await app.getDailyWater('2026-11-22')).totalMl).toBe(0);
    expect(await app.getDailyWater(DATE)).toMatchObject({ totalMl: 750, logs: [first, { amount_ml: 500 }] });
    expect(await app.deleteWaterLog(first.id)).toEqual(first);
    expect(app.undoAction?.label).toBe('Water entry removed');
    expect((await app.getDailyWater(DATE)).totalMl).toBe(500);
    await app.undo(); expect((await app.getDailyWater(DATE)).totalMl).toBe(750);
    expect(await app.deleteWaterLog(generateId())).toBeNull();
    const json = await app.exportJson(); expect(app.previewRestore(json).waterLogs).toBe(2);
    const restored = await open(); await restored.restoreJson(json, 'replace');
    expect(await restored.getDailyWater(DATE)).toEqual(await app.getDailyWater(DATE));
    await restored.restoreJson(json, 'merge'); expect((await restored.getDailyWater(DATE)).totalMl).toBe(750);
    const legacy = JSON.parse(json); delete legacy.water_logs;
    expect(restored.previewRestore(JSON.stringify(legacy)).waterLogs).toBe(0);
    await restored.restoreJson(JSON.stringify(legacy), 'replace');
    expect(await restored.getDailyWater(DATE)).toEqual({ totalMl: 0, logs: [] });
    await app.addWater(200); expect((await app.getDailyWater()).logs[0]?.date).toBe(localDate());
    for (const amount of [0, -1, NaN, Infinity]) await expect(app.addWater(amount, DATE)).rejects.toThrow();
    await expect(app.addWater(100, '2026-02-30')).rejects.toThrow();
    await expect(app.getDailyWater('bad-date')).rejects.toThrow();
  });

  it('persists offline photos across reopen, analyzes one through the AI port and deletes it', async () => {
    const path = join(directory(), 'user.db');
    const ai = { completeJson: vi.fn<AIProvider['completeJson']>().mockResolvedValue(extraction) };
    let app = await open({ aiProviderFactory: () => ai }, path);
    const draft = await app.saveOfflinePhotoDraft({ meal: 'Lunch', note: 'Oats', imageDataUrl: 'data:image/jpeg;base64,AA==', date: DATE });
    await close(app); app = await open({ aiProviderFactory: () => ai }, path);
    expect(await app.listOfflinePhotoDrafts()).toEqual([draft]);
    await prepareAI(app);
    const proposal = await app.captureMealWithAI({ text: draft.note, imageDataUrl: draft.image_data_url, meal: draft.meal, date: draft.date });
    expect(proposal.items).toHaveLength(1);
    expect(ai.completeJson).toHaveBeenCalledWith(expect.objectContaining({ imageDataUrl: draft.image_data_url }));
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
    expect(await app.deleteOfflinePhotoDraft(draft.id)).toEqual(draft);
    expect(await app.listOfflinePhotoDrafts()).toEqual([]);
    expect(await app.deleteOfflinePhotoDraft(draft.id)).toBeNull();
  });

  it('recalculates inline AI portions, removes estimation and saves a reusable meal without confirming the draft', async () => {
    const app = await open({ aiProviderFactory: () => ({ completeJson: async () => extraction }) });
    await prepareAI(app);
    expect(() => app.updateDraftItemQuantity(0, { amount: 200, unit: 'g' })).toThrow('No active draft');
    await expect(app.saveActiveDraftAsMeal('Meal')).rejects.toThrow();
    const proposal = await capture(app); expect(proposal.items[0]?.estimate_range).not.toBeNull();
    const revision = app.getRevision(); const quantity = { amount: 200, unit: 'g' };
    app.updateDraftItemQuantity(0, quantity);
    const edited = app.getActiveDraft()!.proposal;
    const nutrients = calculateNutrition(edited.items[0]!.food, quantity);
    expect(edited.items[0]).toMatchObject({ quantity, nutrients, unknownCount: sumNutrients([nutrients]).unknownCount,
      portion_certainty: 'stated', estimate_range: null });
    expect(edited.manual_quantities?.['0']).toEqual(quantity);
    expect(edited.totals).toEqual(sumNutrients([nutrients])); expect(app.getRevision()).toBeGreaterThan(revision);
    for (const index of [-1, 1, 0.5]) expect(() => app.updateDraftItemQuantity(index, quantity)).toThrow();
    for (const amount of [0, -1, NaN, Infinity]) expect(() => app.updateDraftItemQuantity(0, { amount, unit: 'g' })).toThrow();
    await expect(app.saveActiveDraftAsMeal('  ')).rejects.toThrow();
    const meal = await app.saveActiveDraftAsMeal('  Oats bowl  ');
    expect(meal.name).toBe('Oats bowl'); expect(meal.ingredients[0]).toMatchObject({ quantity, food: edited.items[0]!.food });
    expect((await app.day(DATE)).totals.entryCount).toBe(0); expect(app.getActiveDraft()).not.toBeNull();
    const logged = await app.logMealTemplate(meal.id, 'Breakfast', DATE, 'saved-ai-meal');
    expect(logged.nutrients).toEqual(nutrients); expect((await app.day(DATE)).totals.entryCount).toBe(1);
    expect((await app.listMealTemplates())[0]?.use_count).toBe(1);
  });

  it('exports confirmed diary snapshots safely and preserves the EWMA in weight CSV', async () => {
    const app = await open();
    const entry = await app.confirm({
      food: foodRecordSchema.parse({ id: 'csv-food', name: '=1+1', basis: 'per_serving', prep_state: 'unknown',
        provenance_kind: 'user', nutrients: { kcal: 250, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: null } }),
      quantity: { amount: 1, unit: 'serving' }, meal: '@Lunch', date: DATE, idempotencyKey: 'csv',
    });
    await app.deps.diary.upsertDraft({ ...entry, id: generateId(), idempotency_key: 'csv-draft', food: { ...entry.food, name: 'Unconfirmed' } });
    const rows = (await app.exportDiaryCsv()).trimEnd().split('\r\n').map(row => row.split(','));
    expect(rows).toHaveLength(2);
    const header = rows[0]!; const values = rows[1]!;
    expect(values[header.indexOf('food_name')]).toBe("'=1+1");
    expect(values[header.indexOf('meal')]).toBe("'@Lunch");
    expect(values[header.indexOf('fiber_g')]).toBe(''); expect(values[header.indexOf('kcal')]).toBe('250');
    for (const [index, weight] of [80, 82, 79].entries()) {
      const date = `2026-11-${21 + index}`;
      await app.deps.goals.recordWeighIn({ id: generateId(), date, measured_at: `${date}T08:00:00Z`,
        weight_kg: weight, source: 'manual', external_source_id: null });
    }
    const trend = calculateWeightTrend(await app.deps.goals.listWeighIns());
    const csv = (await app.exportWeightCsv()).trimEnd().split('\r\n').slice(1).map(row => row.split(','));
    expect(csv.map(row => Number(row[3]))).toEqual(trend.map(point => point.trendKg));
    expect(Number(csv[2]![3])).toBeCloseTo(80.08, 10);
    expect(csv[0]).toEqual(['2026-11-21', '2026-11-21T08:00:00Z', '80', '80', 'manual']);
  });

  it('propagates confirmation, edits, delete and Undo through health and deduplicates external weights', async () => {
    const { port, records, samples } = memoryHealth(); const app = await open({ healthPort: port });
    expect(await app.getHealthStatus()).toMatchObject({ nutritionWriteEnabled: false, weightReadEnabled: false,
      permissions: { nutritionWrite: false, weightRead: false }, capability: { available: true } });
    await enableHealth(app);
    expect(await app.getHealthStatus()).toMatchObject({ nutritionWriteEnabled: true, weightReadEnabled: true,
      permissions: { nutritionWrite: true, weightRead: true } });
    const entry = await confirm(app); const externalId = [...records.keys()][0]!;
    expect(records.get(externalId)).toMatchObject({ entryId: entry.id, kcal: 380, sourceAppId: APP_HEALTH_SOURCE_ID });
    expect(records.get(externalId)).not.toHaveProperty('fiberG');
    const updated = await app.updateEntryQuantity(entry, { amount: 200, unit: 'g' });
    expect([...records.keys()]).toEqual([externalId]); expect(records.get(externalId)?.kcal).toBe(760);
    expect(port.writeNutrition).toHaveBeenLastCalledWith(expect.objectContaining({ entryId: entry.id, kcal: 760 }), externalId);
    await app.undo(); expect(records.get(externalId)?.kcal).toBe(380);
    await app.deleteEntry(updated.id); expect(records.size).toBe(0); expect(port.deleteNutrition).toHaveBeenCalledWith(externalId);
    await app.undo(); expect([...records.values()][0]).toMatchObject({ entryId: entry.id, kcal: 380 });
    const sample = { externalId: 'scale-1', date: DATE, measuredAt: `${DATE}T08:00:00Z`, weightKg: 81 };
    samples.push(sample, { ...sample }, { ...sample, externalId: 'own-echo', sourceAppId: APP_HEALTH_SOURCE_ID });
    const revision = app.getRevision();
    expect(await app.syncWeightFromHealth(DATE)).toEqual({ imported: 1, skippedDuplicates: 1, skippedOwnWrites: 1 });
    expect(port.readWeightSamples).toHaveBeenCalledWith(DATE); expect(app.getRevision()).toBeGreaterThan(revision);
    expect(await app.deps.goals.listWeighIns()).toEqual([expect.objectContaining({ weight_kg: 81, source: 'health_connect', external_source_id: 'scale-1' })]);
    const afterImport = app.getRevision();
    expect(await app.syncWeightFromHealth()).toEqual({ imported: 0, skippedDuplicates: 2, skippedOwnWrites: 1 });
    expect(app.getRevision()).toBe(afterImport);
  });

  it('returns a saved Breakfast while Health is pending and queues Undo behind the write', async () => {
    const { port, records } = memoryHealth();
    const write = port.writeNutrition;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    port.writeNutrition = vi.fn(async payload => {
      await pending;
      return write(payload);
    });
    const app = await open({ healthPort: port });
    await enableHealth(app);
    let saved = false;
    const beforeAddRev = app.getResourceRevision('diary', 'goals');
    const beforeAddDay = await app.day(DATE);
    const confirmation = app.confirmToMeals({
      food, quantity: { amount: 100, unit: 'g' }, meals: ['Breakfast'], date: DATE,
    }).then(() => { saved = true; });
    try {
      await vi.waitFor(() => expect(port.writeNutrition).toHaveBeenCalledOnce());
      expect(saved).toBe(true);
      expect((await app.day(DATE)).totals.entryCount).toBe(1);
      expect(app.undoAction?.label).toBe('Added to Breakfast');
      expect(app.dayAfterAdd(DATE, beforeAddRev, beforeAddDay)?.totals.entryCount).toBe(1);
      const afterAddRev = app.getResourceRevision('diary', 'goals');
      const undo = app.undo();
      await vi.waitFor(async () => expect((await app.day(DATE)).totals.entryCount).toBe(0));
      // Resource revision and optimistic cache must invalidate immediately on local Undo commit,
      // even while Health deletion is still queued behind the slow Health write.
      expect(app.getResourceRevision('diary', 'goals')).toBeGreaterThan(afterAddRev);
      expect(app.dayAfterAdd(DATE, beforeAddRev, beforeAddDay)).toBeUndefined();
      expect(port.deleteNutrition).not.toHaveBeenCalled();
      release();
      await undo;
      expect(port.deleteNutrition).toHaveBeenCalledOnce();
      expect(records.size).toBe(0);
    } finally {
      release();
      await confirmation;
    }
  });

  it('prevents stale in-flight confirmations from repopulating Health records after replace or close', async () => {
    const { port, records } = memoryHealth();
    const write = port.writeNutrition;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    port.writeNutrition = vi.fn(async payload => {
      await gate;
      return write(payload);
    });
    const app = await open({ healthPort: port });
    await enableHealth(app);
    const emptyBackup = JSON.stringify({
      schema_version: 2,
      exported_at: new Date().toISOString(),
      diary_days: [],
      custom_foods: [],
      meals: [],
      recipe_batches: [],
      goal_periods: [],
      weigh_ins: [],
      packs: [],
      water_logs: [],
      user_food_units: [],
      custom_food_barcodes: [],
      learned_portions: [],
    });

    const confirmation = app.confirmToMeals({
      food, quantity: { amount: 100, unit: 'g' }, meals: ['Breakfast'], date: DATE,
    });
    const replacing = app.restoreJson(emptyBackup, 'replace');
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      release();
      await Promise.all([confirmation, replacing]);
      expect((await app.day(DATE)).totals.entryCount).toBe(0);
      expect(await app.deps.userDb.getAllAsync('SELECT * FROM health_sync_records')).toEqual([]);
      expect(records.size).toBeLessThanOrEqual(1);
    } finally {
      release();
      await Promise.allSettled([confirmation, replacing]);
    }
  });

  it('ignores Undo and Dismiss calls carrying a stale action identity after a newer action replaces Undo', async () => {
    const app = await open();
    await app.addWater(250, DATE);
    const waterUndo = app.undoAction!;
    expect(waterUndo.label).toBe('Added 250 ml water');
    await app.confirmToMeals({ food, quantity: { amount: 100, unit: 'g' }, meals: ['Breakfast'], date: DATE });
    const mealUndo = app.undoAction!;
    expect(mealUndo.label).toBe('Added to Breakfast');

    // A toast still showing the previous water label cannot undo or dismiss Breakfast.
    await app.undo(waterUndo);
    expect((await app.day(DATE)).totals.entryCount).toBe(1);
    expect(app.undoAction).toBe(mealUndo);
    app.dismissUndo(waterUndo);
    expect(app.undoAction).toBe(mealUndo);

    // Passing the current action identity undoes Breakfast cleanly while keeping water intact.
    await app.undo(mealUndo);
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
    expect((await app.getDailyWater(DATE)).totalMl).toBe(250);
  });

  it('deletes Health records on expired-receipt Undo and ignores expired receipts from before replace', async () => {
    const { port, records } = memoryHealth();
    const app = await open({ healthPort: port });
    await enableHealth(app);
    await confirm(app);
    const receiptUndo = app.undoAction!;
    expect(records.size).toBe(1);

    // Simulate the 8-second toast expiry clearing controller.undoAction before the user taps Undo on a receipt.
    app.dismissUndo();
    expect(app.undoAction).toBeNull();
    await app.undo(receiptUndo, { allowExpired: true });
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
    expect(records.size).toBe(0);
    expect(await app.deps.userDb.getAllAsync('SELECT * FROM health_sync_records')).toEqual([]);

    // An expired receipt captured before restoreJson('replace') must become a safe no-op.
    const second = await confirm(app);
    const staleReceiptUndo = app.undoAction!;
    const emptyBackup = JSON.stringify({
      schema_version: 2, exported_at: new Date().toISOString(),
      diary_days: [], custom_foods: [], meals: [], recipe_batches: [],
      goal_periods: [], weigh_ins: [], packs: [], water_logs: [],
      user_food_units: [], custom_food_barcodes: [], learned_portions: [],
    });
    await app.restoreJson(emptyBackup, 'replace');
    await confirm(app);
    await app.undo(staleReceiptUndo, { allowExpired: true });
    expect((await app.day(DATE)).totals.entryCount).toBe(1);
    expect(await app.deps.diary.getEntry(second.id)).toBeNull();
  });

  it('prevents concurrent logMealTemplate from repopulating Health records after replace', async () => {
    const { port } = memoryHealth();
    const write = port.writeNutrition;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    port.writeNutrition = vi.fn(async payload => {
      await gate;
      return write(payload);
    });
    const app = await open({ healthPort: port });
    await enableHealth(app);
    const meal = await app.saveMealTemplate({ name: 'Quick Oats', ingredients: [{ food, quantity: { amount: 100, unit: 'g' } }] });
    const emptyBackup = JSON.stringify({
      schema_version: 2, exported_at: new Date().toISOString(),
      diary_days: [], custom_foods: [], meals: [], recipe_batches: [],
      goal_periods: [], weigh_ins: [], packs: [], water_logs: [],
      user_food_units: [], custom_food_barcodes: [], learned_portions: [],
    });

    const logging = app.logMealTemplate(meal.id, 'Breakfast', DATE, 'meal-replace-race');
    const replacing = app.restoreJson(emptyBackup, 'replace');
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      release();
      await Promise.all([logging, replacing]);
      expect((await app.day(DATE)).totals.entryCount).toBe(0);
      expect(await app.deps.userDb.getAllAsync('SELECT * FROM health_sync_records')).toEqual([]);
    } finally {
      release();
      await Promise.allSettled([logging, replacing]);
    }
  });

  it('propagates saved meals, batches, copies, moves and draft confirmations with their Undo actions', async () => {
    const { port, records } = memoryHealth();
    const app = await open({ healthPort: port, aiProviderFactory: () => ({ completeJson: async () => extraction }) });
    await enableHealth(app); await prepareAI(app);
    const entry = await confirm(app); await app.undo(); expect(records.size).toBe(0);
    const original = await confirm(app);
    const meal = await app.saveMealTemplate({ name: 'Bowl', ingredients: [{ food, quantity: { amount: 100, unit: 'g' } }] });
    const saved = await app.logMealTemplate(meal.id, 'Lunch', DATE, 'health-saved');
    expect([...records.values()].some(record => record.entryId === saved.id)).toBe(true);
    await app.undo(); expect(records.size).toBe(1);
    const recipe = await app.saveMealTemplate({ name: 'Batch', ingredients: meal.ingredients, cooked_weight_g: 100, servings_count: 1 });
    const batch = await app.cookBatch({ recipeId: recipe.id, cooked_weight_g: 100, servings_count: 1 });
    await app.logBatchServing({ batch, recipeName: recipe.name, amount: { mode: 'grams', grams: 50 }, meal: 'Lunch', date: DATE, idempotencyKey: 'health-batch' });
    expect(records.size).toBe(2); await app.undo(); expect(records.size).toBe(1);
    const copies = await app.copyEntries([original.id], '2026-11-24', 'Dinner');
    expect([...records.values()].some(record => record.entryId === copies[0]?.id)).toBe(true);
    await app.undo(); expect(records.size).toBe(1);
    const copiedMeal = await app.copyMeal(DATE, 'Lunch', '2026-11-24', 'Dinner');
    expect(copiedMeal).toHaveLength(1); expect(records.size).toBe(2); await app.undo(); expect(records.size).toBe(1);
    await app.moveEntries([original.id], DATE, 'Snack');
    expect([...records.values()][0]?.meal).toBe('Snack'); await app.undo(); expect([...records.values()][0]?.meal).toBe('Lunch');
    await capture(app); const pending = app.confirmActiveDraft('health-draft');
    expect(() => app.updateDraftItemQuantity(0, { amount: 200, unit: 'g' })).toThrow('being confirmed');
    const confirmed = await pending; expect(records.size).toBe(2);
    expect([...records.values()].some(record => record.entryId === confirmed[0]?.id)).toBe(true);
    await app.undo(); expect(records.size).toBe(1);
    await app.deleteEntries([original.id]); expect(records.size).toBe(0);
    await app.undo(); expect([...records.values()][0]?.entryId).toBe(original.id);
    expect(await app.deps.diary.getEntry(entry.id)).toBeNull();
  });

  it('keeps local diary mutations working when the health adapter fails', async () => {
    const { port } = memoryHealth(); const app = await open({ healthPort: port }); await enableHealth(app);
    vi.mocked(port.writeNutrition).mockRejectedValue(new Error('Health is offline'));
    const entry = await confirm(app); expect(await app.deps.diary.getEntry(entry.id)).toEqual(entry);
    const updated = await app.updateEntryQuantity(entry, { amount: 50, unit: 'g' });
    expect((await app.day(DATE)).totals.nutrients?.kcal).toBe(190);
    vi.mocked(port.writeNutrition).mockImplementation(async () => ({ externalRecordId: 'external-local-test' }));
    await app.updateEntryQuantity(updated, { amount: 100, unit: 'g' });
    vi.mocked(port.deleteNutrition).mockRejectedValue(new Error('Health delete failed'));
    await app.deleteEntry(entry.id); expect(await app.deps.diary.getEntry(entry.id)).toBeNull();
    vi.mocked(port.writeNutrition).mockRejectedValue(new Error('Health restore failed'));
    await app.undo(); expect(await app.deps.diary.getEntry(entry.id)).toMatchObject({ quantity: { amount: 100 } });
    vi.mocked(port.readWeightSamples).mockRejectedValue(new Error('Health read failed'));
    expect(await app.syncWeightFromHealth()).toMatchObject({ imported: 0, error: 'Health read failed' });
  });

  it('persists lead metric and health preferences across reopening while defaults keep health disabled', async () => {
    const path = join(directory(), 'user.db'); let app = await open({}, path);
    expect(await app.getPreferences()).toMatchObject({ leadMetric: 'calories', healthNutritionWriteEnabled: false, healthWeightReadEnabled: false });
    expect((await app.getHealthStatus()).capability).toMatchObject({ available: false, platform: null });
    await app.updatePreferences({ leadMetric: 'water', healthNutritionWriteEnabled: true, healthWeightReadEnabled: true });
    await close(app); app = await open({}, path);
    expect(await app.getPreferences()).toMatchObject({ leadMetric: 'water', healthNutritionWriteEnabled: true, healthWeightReadEnabled: true });
    // A preference alone cannot make an unlinked OS adapter available.
    const entry: DiaryEntrySnapshot = await confirm(app); expect(await app.deps.diary.getEntry(entry.id)).toEqual(entry);
  });

  it('pins and deletes custom foods and saved meals while keeping library pins clean', async () => {
    const app = await open();
    const savedFood = await app.saveCustomFood(food);
    await app.toggleFoodPin(savedFood, true);
    const pinsBefore = await app.deps.userDb.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryVisualPins');
    expect(JSON.parse(pinsBefore!.value_json)).toHaveLength(1);
    await app.deleteCustomFood(savedFood.id);
    expect(await app.deps.library.getCustomFood(savedFood.id)).toBeNull();
    const pinsAfter = await app.deps.userDb.getFirstAsync<{ value_json: string }>('SELECT value_json FROM preferences WHERE key=?', 'libraryVisualPins');
    expect(JSON.parse(pinsAfter!.value_json)).toEqual([]);

    const meal = await app.saveMealTemplate({ name: 'Oats meal', ingredients: [{ food, quantity: { amount: 100, unit: 'g' } }] });
    const mealFood = await app.deps.catalog.getById(null, `meal:${meal.id}`);
    await app.toggleFoodPin(mealFood!, true);
    expect((await app.deps.library.getMealTemplate(meal.id))?.pinned).toBe(true);
    await app.deleteMealTemplate(meal.id);
    expect(await app.deps.library.getMealTemplate(meal.id)).toBeNull();
  });
});
