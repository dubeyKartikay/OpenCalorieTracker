import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FoodSourceRegistry } from '../../catalog';
import { AIError, clearOAuthJwksCache, OPENAI_ISSUER, OPENAI_JWKS_URI, OPENAI_REQUIRED_PLAN_SCOPE, OPENAI_REVOKE_ENDPOINT, OPENAI_TOKEN_ENDPOINT } from '../../ai';
import type { AIProvider, LoopbackAuthPort, MealExtraction } from '../../ai';
import { calculateNutrition, foodRecordSchema, generateId } from '../../domain';
import { DiaryRepo, GoalsRepo, LibraryRepo, migrateDatabase, PacksRepo } from '../../storage';
import { createNodeSqliteDriver } from '../../storage/nodeDriver';
import { AppController } from '../controller';
import type { ControllerDependencies } from '../controller';
import { createMemoryCredentialStore, maskSecretKey } from '../credentials';

let onOpenBrowserUrl: ((url: string) => void) | null = null;
vi.mock('@sqlite.org/sqlite-wasm/sqlite3.wasm', () => ({ default: 1 }));
vi.mock('expo-web-browser', () => ({
  openBrowserAsync: async (url: string) => {
    onOpenBrowserUrl?.(url);
    return { type: 'opened' };
  },
  dismissBrowser: () => {},
}));
vi.mock('expo-asset', () => ({ Asset: { fromModule: () => ({
  uri: resolve('node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm'),
  async downloadAsync() {},
}) } }));

const DATE = '2026-11-23';
const directories: string[] = [];
const controllers: AppController[] = [];
const question: MealExtraction['clarifying_questions'][number] = {
  id: 'fat', topic: 'cooking_fat', label: 'Cooking fat?', options: [
    { id: 'ghee', label: '1 tsp ghee', effect: { kind: 'add_food', query: 'ghee', amount: 1, unit: 'tsp' } },
    { id: 'none', label: 'None', effect: { kind: 'none' } },
  ],
};
const extraction: MealExtraction = { items: [
  { query: 'roti', display_name: 'Roti', prep_state: 'cooked', amount: 2, unit: 'roti', portion_certainty: 'stated' },
  { query: 'arhar dal', display_name: 'Dal', prep_state: 'cooked', amount: 100, unit: 'g', portion_certainty: 'estimated', estimate_range: { min_g: 80, max_g: 120 } },
], clarifying_questions: [question] };
function mockAI() {
  return { completeJson: vi.fn<AIProvider['completeJson']>().mockImplementation(async request => {
    if (request.instructions.startsWith('Choose one')) {
      const ambiguous = JSON.parse(request.userText) as { item_index: number }[];
      return { selections: ambiguous.map(item => ({ item_index: item.item_index, chosen_candidate_index: 0 })) };
    }
    return extraction;
  }) };
}
async function open(extra: Partial<ControllerDependencies> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'oct-slice3-')); directories.push(directory);
  const userDb = createNodeSqliteDriver(join(directory, 'user.db')); await migrateDatabase(userDb);
  const offCacheDb = createNodeSqliteDriver(join(directory, 'off_cache.sqlite'));
  const credentials = createMemoryCredentialStore();
  const ai = mockAI();
  const app = new AppController({ userDb, offCacheDb, credentials, catalog: new FoodSourceRegistry(userDb),
    diary: new DiaryRepo(userDb), library: new LibraryRepo(userDb), goals: new GoalsRepo(userDb), packs: new PacksRepo(userDb),
    aiProviderFactory: () => ai, ...extra });
  controllers.push(app);
  for (const name of ['usda-fdc-starter', 'custom-home-pack']) {
    const path = resolve(`assets/packs/${name}.octpack.sqlite`);
    await app.installPack(createNodeSqliteDriver(path, { readOnly: true }), path, name === 'custom-home-pack' ? 50 : 100);
  }
  return { app, credentials, ai, directory };
}
async function connect(app: AppController) { await app.setAIConsent(true); await app.saveApiKey('  sk-proj-test-secret-9d3f  '); }
async function capture(app: AppController) { return app.captureMealWithAI({ text: '2 roti and 100 g dal', meal: 'Lunch', date: DATE }); }
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllGlobals();
  for (const controller of controllers.splice(0)) await controller.close();
  for (const directory of directories.splice(0)) rmSync(directory, { force: true, recursive: true });
});

describe('Slice 3 against real SQLite and compiled packs', () => {
  it('opens both compiled packs with real SQLite WASM, searches FTS5 and enforces read-only SQL', async () => {
    const { createWebSqliteDriver } = await import('../webSqliteDriver');
    const userDb = await createWebSqliteDriver();
    await migrateDatabase(userDb);
    const app = new AppController({ userDb, catalog: new FoodSourceRegistry(userDb), diary: new DiaryRepo(userDb),
      library: new LibraryRepo(userDb), goals: new GoalsRepo(userDb), packs: new PacksRepo(userDb) });
    controllers.push(app);
    for (const name of ['usda-fdc-starter', 'custom-home-pack']) {
      const path = resolve(`assets/packs/${name}.octpack.sqlite`);
      const db = await createWebSqliteDriver({ bytes: new Uint8Array(readFileSync(path)), readOnly: true });
      await expect(db.runAsync('DELETE FROM foods')).rejects.toThrow();
      await app.installPack(db, path, name === 'custom-home-pack' ? 50 : 100);
    }
    expect((await app.search('oats')).database.length).toBeGreaterThan(0);
    expect((await app.search('roti')).database[0]!.food.source_pack_id).toBe('custom-home-pack');
    expect(await app.resolveBarcode('8901262010016')).toMatchObject({ status: 'found', tier: 'pack' });
    await app.confirm({
      food: foodRecordSchema.parse({ id: 'wasm-lunch', name: 'Lunch bowl', basis: 'per_serving', prep_state: 'prepared',
        provenance_kind: 'user', nutrients: { kcal: 250, protein_g: 15, carbs_g: 30, fat_g: 8, fiber_g: null } }),
      quantity: { amount: 1, unit: 'serving' }, meal: 'Lunch', date: DATE, idempotencyKey: 'wasm-confirm',
    });
    expect((await app.day(DATE)).totals.nutrients!.kcal).toBe(250);
  });

  it('round-trips real WASM database images through the IndexedDB port and saves rolled-back state', async () => {
    // Only the browser IO port is simulated; the SQL engine, exported images and migrations are real.
    const images = new Map<string, ArrayBuffer>();
    const idb = { open: vi.fn((name: string) => {
      expect(name).toBe('oct-web-storage');
      const database = { createObjectStore() {}, transaction: () => {
        const tx = { oncomplete: null as (() => void) | null, objectStore: () => ({
          get(key: string) {
            const request = { result: images.get(key), onsuccess: null as (() => void) | null };
            queueMicrotask(() => request.onsuccess?.()); return request;
          },
          put(value: ArrayBuffer, key: string) {
            images.set(key, value.slice(0)); queueMicrotask(() => tx.oncomplete?.());
          },
        }) };
        return tx;
      } };
      const request = { result: database, onupgradeneeded: null as (() => void) | null, onsuccess: null as (() => void) | null };
      queueMicrotask(() => { request.onupgradeneeded?.(); request.onsuccess?.(); }); return request;
    }) };
    vi.stubGlobal('indexedDB', idb);
    const { createWebSqliteDriver } = await import('../webSqliteDriver');
    let db = await createWebSqliteDriver({ name: 'user.db' });
    try {
      await migrateDatabase(db);
      await db.runAsync("INSERT INTO preferences VALUES('aiModel','\"gpt-5\"','2026-11-23')");
      await expect(db.withTransactionAsync(async tx => {
        await tx.runAsync("UPDATE preferences SET value_json='\"uncommitted\"' WHERE key='aiModel'");
        throw new Error('Rollback');
      })).rejects.toThrow('Rollback');
    } finally { await db.closeAsync(); }
    expect(new TextDecoder().decode(images.get('user.db')!.slice(0, 15))).toBe('SQLite format 3');
    db = await createWebSqliteDriver({ name: 'user.db' });
    try {
      expect(await db.getFirstAsync('SELECT value_json FROM preferences WHERE key=?', 'aiModel')).toEqual({ value_json: '"gpt-5"' });
      await db.runAsync("UPDATE preferences SET value_json='\"gpt-5-mini\"' WHERE key='aiModel'");
    } finally { await db.closeAsync(); }
    db = await createWebSqliteDriver({ name: 'user.db' });
    try { expect(await db.getFirstAsync('SELECT value_json FROM preferences WHERE key=?', 'aiModel')).toEqual({ value_json: '"gpt-5-mini"' }); }
    finally { await db.closeAsync(); }
    const offCache = await createWebSqliteDriver({ name: 'off_cache.sqlite' });
    try {
      await offCache.execAsync('CREATE TABLE cache_marker (id INTEGER)');
      expect(await offCache.getFirstAsync("SELECT name FROM sqlite_master WHERE name='preferences'")).toBeNull();
    } finally { await offCache.closeAsync(); }
    expect(images.has('off_cache.sqlite')).toBe(true);
    expect(images.get('off_cache.sqlite')!.byteLength).not.toBe(images.get('user.db')!.byteLength);
  });

  it.each([
    ['8901262010016', 'ean_13', 'custom-amul-taaza-toned-milk'],
    ['04252614', 'upc_e', 'custom-lime-sparkling-water-test'],
    ['96385074', 'ean_8', 'custom-marie-biscuits-test'],
  ])('resolves bundled barcode %s with its exact symbology', async (code, symbology, id) => {
    const { app } = await open();
    expect(await app.resolveBarcode(code, symbology)).toMatchObject({ status: 'found', tier: 'pack', food: { id } });
  });

  it('saves an unknown barcode as a personal food for the next lookup', async () => {
    const { app } = await open();
    const code = '4006381333931';
    expect(await app.resolveBarcode(code)).toMatchObject({ status: 'not_found', liveLookupAttempted: false });
    const food = foodRecordSchema.parse({ id: generateId(), name: 'My label food', prep_state: 'prepared', basis: 'per_100g',
      provenance_kind: 'user', nutrients: { kcal: 230, protein_g: 5, carbs_g: 25, fat_g: 12 } });
    await app.saveCustomFoodWithBarcode(food, { rawCode: code });
    expect(await app.resolveBarcode(code)).toMatchObject({ status: 'found', tier: 'personal', food });
    await expect(app.saveCustomFoodWithBarcode({ ...food, name: '' }, { rawCode: code })).rejects.toThrow();
    expect((await app.deps.library.listCustomFoods())).toEqual([food]);
    expect(app.parseLabelText('Per 100 g\nEnergy 230 kcal\nProtein 5 g\nCarbohydrate 25 g\nFat 12 g')).toMatchObject({ basis: 'per_100g', nutrients: { kcal: 230, protein_g: 5 } });
  });

  it('defaults live OFF lookup off, enables it by preference and caches only in off_cache.sqlite', async () => {
    const { app } = await open();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ status: 1, product: {
      code: '4006381333931', product_name: 'Opt-in food', nutriments: {
        'energy-kcal_100g': 123, proteins_100g: 2, carbohydrates_100g: 9, fat_100g: 3,
      },
    } }));
    vi.stubGlobal('fetch', fetch);
    expect(await app.getPreferences()).toMatchObject({ allowLiveOffLookup: false, aiModel: 'gpt-6.2-sol', aiConsentAccepted: false });
    expect(await app.resolveBarcode('4006381333931')).toMatchObject({ status: 'not_found', liveLookupAttempted: false });
    expect(fetch).not.toHaveBeenCalled();
    await app.updatePreferences({ allowLiveOffLookup: true });
    expect(await app.resolveBarcode('4006381333931')).toMatchObject({ status: 'found', tier: 'off_live' });
    await app.updatePreferences({ allowLiveOffLookup: false });
    expect(await app.resolveBarcode('4006381333931')).toMatchObject({ status: 'found', tier: 'off_cache' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(await app.deps.offCacheDb!.getFirstAsync('SELECT COUNT(*) AS count FROM off_products')).toEqual({ count: 1 });
    expect(await app.deps.userDb.getFirstAsync("SELECT name FROM sqlite_master WHERE name='off_products'")).toBeNull();
    expect(await app.exportJson()).not.toContain('Opt-in food');
  });

  it.each(['disabled', 'revoked', 'unknown reference', 'match', 'incomplete', 'offline'] as const)(
    'searches Open Food Facts after local AI results and preserves provenance on confirmation (%s)', async scenario => {
      const query = 'Havmor ice cream cake';
      const fetch = vi.fn<typeof globalThis.fetch>();
      vi.stubGlobal('fetch', fetch);
      if (scenario === 'offline') fetch.mockRejectedValue(new Error('Offline'));
      else fetch.mockResolvedValue(Response.json({ products: [{
        code: '4006381333931', product_name: 'Ice cream cake', brands: 'Havmor',
        nutriments: scenario === 'incomplete' ? {} : { 'energy-kcal_100g': 240, proteins_100g: 4, carbohydrates_100g: 29, fat_100g: 12 },
      }] }));
      const call = (name: string, args: unknown) => [{ type: 'function_call', name, call_id: name, arguments: JSON.stringify(args) }];
      const completeWithTools = vi.fn<NonNullable<AIProvider['completeWithTools']>>();
      const { app } = await open({ aiProviderFactory: () => ({ ...mockAI(), completeWithTools }) });
      await connect(app);
      expect((await app.getPreferences()).allowAIProductSearch).toBe(false);
      await app.updatePreferences(scenario === 'disabled' ? { allowLiveOffLookup: true } : { allowAIProductSearch: true });
      completeWithTools
        .mockImplementationOnce(async ({ tools }) => {
          expect(tools.some(tool => tool.name === 'search_open_food_facts')).toBe(scenario !== 'disabled');
          return call('search_foods', { queries: [{ query: 'roti' }, { query }] });
        })
        .mockImplementationOnce(async ({ history }) => {
          const { results } = JSON.parse(String(history.at(-1)?.output));
          expect(results[0].query_ref).toBeUndefined();
          expect(Boolean(results[1].query_ref)).toBe(scenario !== 'disabled');
          if (scenario === 'revoked') await app.updatePreferences({ allowAIProductSearch: false });
          return call('search_open_food_facts', { query_ref: scenario === 'unknown reference' ? 'unknown' : results[1].query_ref ?? 'query_1' });
        })
        .mockImplementationOnce(async ({ history }) => {
          const output = JSON.parse(String(history.at(-1)?.output));
          const candidate = output.candidates?.[0];
          if (scenario === 'match') expect(candidate).toMatchObject({ source: 'Open Food Facts', brand: 'Havmor' });
          else expect(candidate).toBeUndefined();
          return call('set_draft', { clarification_needs: [], items: [{
            query, display_name: query, candidate_ref: candidate?.candidate_ref ?? null, food_form: 'other',
            prep_state: 'unknown', amount: 50, unit: 'g', portion_certainty: 'stated',
            estimated_fallback_per_100g: { kcal: 200, protein_g: 4, carbs_g: 28, fat_g: 8, fiber_g: null },
          }] });
        })
        .mockResolvedValueOnce(call('finalize_draft', { reviewed_revision: 1, clarifying_questions: [] }));
      const draft = await app.captureMealWithAI({ text: 'My private meal note, 50 g Havmor icecream cake', meal: 'Snack', date: DATE });
      if (scenario === 'disabled' || scenario === 'revoked' || scenario === 'unknown reference') {
        expect(fetch).not.toHaveBeenCalled();
        expect(app.getActiveDraft()?.turns[0]?.activity).not.toContainEqual(expect.objectContaining({ tool: 'search_open_food_facts' }));
      } else {
        expect(fetch).toHaveBeenCalledOnce();
        const url = new URL(String(fetch.mock.calls[0]![0]));
        expect(url.searchParams.get('search_terms')).toBe(query);
        expect(app.getActiveDraft()?.turns[0]?.activity).toContainEqual(expect.objectContaining({
          tool: 'search_open_food_facts', rows: [expect.objectContaining({ query, unavailable: scenario === 'offline' })],
        }));
      }
      expect((await app.day(DATE)).totals.entryCount).toBe(0);
      const match = scenario === 'match';
      expect(draft.items[0]?.sourceLabel).toBe(match ? 'Open Food Facts' : 'AI estimate');
      const [entry] = await app.confirmActiveDraft();
      expect(entry?.provenance_kind).toBe(match ? 'database' : 'ai_estimate');
      if (match) expect(entry?.food).toMatchObject({ source_pack_id: 'open-food-facts-live', source_id: '4006381333931' });
      expect((await app.day(DATE)).totals.nutrients?.kcal).toBe(match ? 120 : 100);
    },
  );

  it.each(['consent', 'disconnect', 'reset', 'product search'] as const)(
    'aborts an in-flight product request when revoking %s', async reason => {
      const started = Promise.withResolvers<AbortSignal>();
      vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation((_url, init) => {
        started.resolve(init!.signal!);
        return new Promise(() => {});
      }));
      const query = 'Havmor ice cream cake';
      const call = (name: string, args: unknown) => [{ type: 'function_call', name, call_id: name, arguments: JSON.stringify(args) }];
      const completeWithTools = vi.fn<NonNullable<AIProvider['completeWithTools']>>()
        .mockResolvedValueOnce(call('search_foods', { queries: [{ query }] }))
        .mockResolvedValueOnce(call('search_open_food_facts', { query_ref: 'query_1' }))
        .mockResolvedValueOnce(call('set_draft', { clarification_needs: [], items: [{
          query, display_name: query, candidate_ref: null, food_form: 'other', prep_state: 'unknown',
          amount: 50, unit: 'g', portion_certainty: 'stated',
          estimated_fallback_per_100g: { kcal: 200, protein_g: 4, carbs_g: 28, fat_g: 8, fiber_g: null },
        }] }))
        .mockResolvedValueOnce(call('finalize_draft', { reviewed_revision: 1, clarifying_questions: [] }));
      const { app } = await open({ aiProviderFactory: () => ({ ...mockAI(), completeWithTools }) });
      await connect(app);
      await app.updatePreferences({ allowAIProductSearch: true });
      const pending = app.captureMealWithAI({ text: query, meal: 'Snack', date: DATE });
      const signal = await started.promise;
      expect(signal.aborted).toBe(false);
      const outcome = reason === 'product search'
        ? expect(pending).resolves.toMatchObject({ items: [{ provenance_kind: 'ai_estimate' }] })
        : expect(pending).rejects.toMatchObject({ code: reason === 'consent' ? 'refusal' : 'not_connected' });
      if (reason === 'consent') await app.setAIConsent(false);
      if (reason === 'disconnect') await app.disconnectAI();
      if (reason === 'reset') await app.deleteLocalData();
      if (reason === 'product search') await app.updatePreferences({ allowAIProductSearch: false });
      expect(signal.aborted).toBe(true);
      await outcome;
      expect(completeWithTools).toHaveBeenCalledTimes(reason === 'product search' ? 4 : 2);
    },
  );

  it('keeps credentials in session memory, masks keys, grounds AI locally and confirms/undoes a whole meal', async () => {
    const { app, credentials, ai } = await open();
    await connect(app); await app.setAIModel('gpt-6.2-astra');
    expect(await credentials.getApiKey()).toBe('sk-proj-test-secret-9d3f');
    expect(await app.getAIStatus()).toMatchObject({ mode: 'api_key', model: 'gpt-6.2-astra', consentAccepted: true, maskedKey: 'sk-proj-••••9d3f' });
    const proposal = await capture(app);
    expect(proposal.items).toHaveLength(2);
    expect(proposal.items.every(item => item.provenance_kind === 'database' && item.food.source_pack_id === 'custom-home-pack')).toBe(true);
    for (const item of proposal.items) expect(item.nutrients).toEqual(calculateNutrition(item.food, item.quantity));
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
    const calls = ai.completeJson.mock.calls.length;
    vi.useFakeTimers(); const start = Date.now();
    const answered = (await app.answerDraftQuestion('fat', 'ghee'))!;
    expect(Date.now() - start).toBe(0); vi.useRealTimers();
    expect(ai.completeJson).toHaveBeenCalledTimes(calls);
    expect(answered.items).toHaveLength(3);
    expect(answered.items[2]!.food).toMatchObject({ id: 'usda-ghee', source_pack_id: 'usda-fdc-starter' });
    expect((await app.answerDraftQuestion('fat', 'ghee'))!.totals).toEqual(answered.totals);
    const before = app.getResourceRevision('diary', 'goals');
    const entries = await app.confirmActiveDraft('meal-test');
    expect(app.additionsSince(DATE, before)).toEqual(entries);
    expect(entries).toHaveLength(3); expect(app.getActiveDraft()).toBeNull(); expect(app.undoAction?.label).toContain('3 items');
    expect((await app.day(DATE)).totals.nutrients).toEqual(answered.totals.nutrients);
    expect(entries[1]).toMatchObject({ portion_certainty: 'estimated', estimate_range: expect.any(Object) });
    const frozen = JSON.stringify(entries);
    await app.setPackEnabled('custom-home-pack', false);
    expect(JSON.stringify((await app.day(DATE)).day!.entries)).toBe(frozen);
    const backup = await app.exportJson();
    expect(backup).not.toContain('sk-proj-test-secret'); expect(backup).not.toContain('oauth-token');
    await app.undo(); expect((await app.day(DATE)).totals.entryCount).toBe(0); expect(app.undoAction).toBeNull();
  });

  it('rolls all confirmations back on a later failure and preserves the reviewed draft', async () => {
    const { app } = await open(); await connect(app); await capture(app);
    const draft = app.getActiveDraft();
    await app.deps.userDb.execAsync("CREATE TRIGGER reject_second BEFORE INSERT ON diary_entries WHEN NEW.idempotency_key='atomic:1' BEGIN SELECT RAISE(ABORT,'confirmation failure'); END");
    const undo = app.undoAction;
    await expect(app.confirmActiveDraft('atomic')).rejects.toThrow('confirmation failure');
    expect(app.getActiveDraft()).toBe(draft); expect(app.undoAction).toBe(undo);
    expect(await app.deps.userDb.getFirstAsync('SELECT COUNT(*) AS count FROM diary_entries')).toEqual({ count: 0 });
    expect(await app.deps.userDb.getFirstAsync('SELECT COUNT(*) AS count FROM learned_portions')).toEqual({ count: 0 });
    await app.deps.userDb.execAsync('DROP TRIGGER reject_second');
    const first = app.confirmActiveDraft('atomic'); const second = app.confirmActiveDraft('atomic');
    expect(first).toBe(second); expect(await first).toHaveLength(2);
    expect(await app.confirmActiveDraft('atomic')).toEqual([]);
  });

  it('removes exactly one draft item, recalculates unknown counts and discards without diary writes', async () => {
    const { app } = await open(); await connect(app); await capture(app);
    app.removeDraftItem('0');
    expect(app.getActiveDraft()!.proposal.items).toHaveLength(1);
    expect(app.getActiveDraft()!.proposal.totals.entryCount).toBe(1);
    const remaining = app.getActiveDraft()!.proposal.items[0]!;
    expect(app.getActiveDraft()!.proposal.totals.unknownCount).toEqual(remaining.unknownCount);
    expect((await app.answerDraftQuestion('fat', 'ghee'))!.items).toHaveLength(2);
    app.removeDraftItem('1');
    expect(app.getActiveDraft()!.proposal.items).toHaveLength(1);
    expect(app.getActiveDraft()!.proposal.clarifying_questions).toHaveLength(0);
    app.removeDraftItem('100'); expect(app.getActiveDraft()!.proposal.items).toHaveLength(1);
    app.removeDraftItem('0'); expect(app.getActiveDraft()).toBeNull();
    await capture(app); app.discardActiveDraft();
    expect(app.getActiveDraft()).toBeNull(); expect((await app.day(DATE)).totals.entryCount).toBe(0);
  });

  it('disconnects both credential modes without changing immutable diary entries', async () => {
    const { app, credentials } = await open(); await connect(app); await capture(app);
    const entries = await app.confirmActiveDraft();
    await credentials.setOAuthToken('test-oauth-token');
    expect((await app.getAIStatus()).mode).toBe('chatgpt_oauth');
    await app.disconnectAI();
    expect(await credentials.getApiKey()).toBeNull(); expect(await credentials.getOAuthToken()).toBeNull();
    expect(await app.getAIStatus()).toMatchObject({ mode: 'disconnected', maskedKey: null });
    expect((await app.day(DATE)).day!.entries).toEqual(entries);
    await expect(capture(app)).rejects.toMatchObject({ code: 'not_connected' });
    expect((await app.day(DATE)).day!.entries).toEqual(entries);
    expect(await app.connectChatGPTOAuth()).toEqual({ ok: false, message: 'Sign in with ChatGPT requires a native mobile dev build with the 127.0.0.1 loopback listener. You can connect an OpenAI API key right now, or keep tracking manually.' });
  });

  it('throws safe AI errors and preserves diary and existing draft on failure/cancellation', async () => {
    const { app, ai } = await open();
    await expect(app.saveApiKey('  ')).rejects.toThrow('Enter');
    await expect(capture(app)).rejects.toBeInstanceOf(AIError);
    await connect(app); await capture(app); const draft = app.getActiveDraft();
    ai.completeJson.mockRejectedValueOnce(new Error('secret provider diagnostic'));
    await expect(capture(app)).rejects.toMatchObject({ code: 'network' });
    expect(app.getActiveDraft()).toBe(draft); expect((await app.day(DATE)).totals.entryCount).toBe(0);
    const signal = AbortSignal.abort();
    await expect(app.captureMealWithAI({ text: 'meal', meal: 'Lunch', signal })).rejects.toMatchObject({ code: 'timeout' });
    expect(app.getActiveDraft()).toBe(draft);
    expect(await createMemoryCredentialStore().getApiKey()).toBeNull();
    expect(maskSecretKey('tiny')).not.toContain('tiny');
  });

  it('extracts a label into a draft without diary writes', async () => {
    const { app, ai } = await open(); await connect(app);
    const label = { name: 'Label food', brand: null, basis: 'per_100g', serving_g: null, serving_ml: null,
      kcal: 100, protein_g: 3, carbs_g: 4, fat_g: 5, fiber_g: null, sugar_g: 0, sat_fat_g: null, sodium_mg: null };
    ai.completeJson.mockResolvedValueOnce(label);
    expect(await app.extractLabelFromImage('data:image/png;base64,aGVsbG8=')).toEqual(label);
    expect(app.getActiveDraft()).toBeNull(); expect((await app.day(DATE)).totals.entryCount).toBe(0);
  });

  it('prevents an in-flight OAuth refresh from restoring credentials after sign-out or switching to an API key', async () => {
    let resolveRefresh!: (response: Response) => void;
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async url => {
      if (url === OPENAI_TOKEN_ENDPOINT) {
        return new Promise<Response>(resolve => { resolveRefresh = resolve; });
      }
      if (url === OPENAI_REVOKE_ENDPOINT) {
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${String(url)}`);
    });
    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await credentials.setOAuthSession!({
      accessToken: 'expired-oauth-token',
      refreshToken: 'refresh-old',
      clientId: 'oaiapp_test',
      expiresAtMs: Date.now() - 10_000,
    });

    // Start capture while OAuth token needs refresh -> refresh hangs in flight
    const pendingCapture = capture(app);
    await vi.waitFor(() => expect(aiFetch).toHaveBeenCalledWith(OPENAI_TOKEN_ENDPOINT, expect.anything()));

    // User switches to an API key before refresh resolves
    await app.saveApiKey('sk-proj-fresh-api-key-9999');

    // Release delayed refresh response
    resolveRefresh(Response.json({
      access_token: 'stale-refreshed-oauth',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'refresh-stale-2',
    }));

    await expect(pendingCapture).rejects.toMatchObject({ code: 'not_connected' });
    expect(await credentials.getOAuthSession!()).toBeNull();
    expect(await app.getAIStatus()).toMatchObject({ mode: 'api_key', maskedKey: 'sk-proj-••••9999' });
  });

  it('clears local credentials even when remote OAuth revocation fails', async () => {
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('offline'));
    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await credentials.setOAuthSession!({
      accessToken: 'active-oauth',
      refreshToken: 'refresh-1',
      clientId: 'oaiapp_test',
      expiresAtMs: Date.now() + 600_000,
    });
    const result = await app.disconnectAI();
    expect(result).toEqual({ revokedRemote: false });
    expect(await credentials.getOAuthSession!()).toBeNull();
    expect((await app.getAIStatus()).mode).toBe('disconnected');
  });

  it('verifies ID token, required plan scope, client ID, and account subject before replacing credentials', async () => {
    clearOAuthJwksCache();
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k-e2e', alg: 'RS256', use: 'sig' };
    const encodePart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signIdToken = (claims: Record<string, unknown>) => {
      const signingInput = `${encodePart({ alg: 'RS256', typ: 'JWT', kid: 'k-e2e' })}.${encodePart(claims)}`;
      const sig = createSign('RSA-SHA256').update(signingInput).sign(privateKey).toString('base64url');
      return `${signingInput}.${sig}`;
    };

    let lastNonce = '';
    let callbackClientId = 'oaiapp_registered';
    let returnClientId = true;
    let rejectTokenExchange = false;
    let requestedClientId: string | null = null;
    let tokenScope = `openid profile email ${OPENAI_REQUIRED_PLAN_SCOPE} offline_access`;
    let tokenSubject = 'acct-primary';
    let resolveCallback: ((result: { code: string; state: string; clientId?: string }) => void) | null = null;
    let currentState = '';

    const loopbackAuth: LoopbackAuthPort = {
      listen: async ({ expectedState }) => {
        currentState = expectedState;
        return {
          port: 49152,
          callback: new Promise(resolve => { resolveCallback = resolve; }),
          close: async () => {},
        };
      },
    };
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async url => {
      if (url === OPENAI_JWKS_URI) return Response.json({ keys: [jwk] });
      if (url === OPENAI_TOKEN_ENDPOINT) {
        if (rejectTokenExchange) {
          return Response.json({ error: 'invalid_grant', error_description: 'private provider diagnostic' }, { status: 400 });
        }
        const nowSec = Math.floor(Date.now() / 1000);
        return Response.json({
          access_token: 'oauth-access-1',
          refresh_token: 'oauth-refresh-1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: tokenScope,
          id_token: signIdToken({
            iss: OPENAI_ISSUER,
            aud: callbackClientId,
            sub: tokenSubject,
            nonce: lastNonce,
            iat: nowSec - 5,
            exp: nowSec + 600,
          }),
        });
      }
      throw new Error(`Unexpected fetch URL: ${String(url)}`);
    });

    const { app, credentials } = await open({ loopbackAuth, aiFetch });
    await connect(app); // Start with an existing API key
    onOpenBrowserUrl = (url: string) => {
      const params = new URL(url).searchParams;
      lastNonce = params.get('nonce') ?? '';
      requestedClientId = params.get('client_id');
      queueMicrotask(() => {
        resolveCallback?.({ code: 'auth-code-1', state: currentState, ...(returnClientId ? { clientId: callbackClientId } : {}) });
      });
    };

    try {
      returnClientId = false;
      expect(await app.connectChatGPTOAuth()).toEqual({
        ok: false,
        message: 'OpenAI returned from sign-in without issuing a client ID. Registration is incomplete.',
      });
      expect(aiFetch).not.toHaveBeenCalledWith(OPENAI_TOKEN_ENDPOINT, expect.anything());

      returnClientId = true;
      rejectTokenExchange = true;
      expect(await app.connectChatGPTOAuth()).toEqual({
        ok: false,
        message: 'OpenAI rejected the token request (invalid_grant).',
      });
      expect(await credentials.getOAuthRegistration?.()).toEqual({ clientId: 'oaiapp_registered' });
      expect(await credentials.getOAuthSession?.()).toBeNull();
      rejectTokenExchange = false;
      returnClientId = false;

      // 1. Missing required plan-sharing scope must fail without clearing the existing API key
      tokenScope = 'openid profile email';
      const missingScope = await app.connectChatGPTOAuth();
      expect(missingScope.ok).toBe(false);
      expect(requestedClientId).toBe('oaiapp_registered');
      expect(await credentials.getApiKey()).toBe('sk-proj-test-secret-9d3f');
      expect(await credentials.getOAuthSession!()).toBeNull();

      // 2. Valid sign-in succeeds, saves accountSubject, and replaces API key
      tokenScope = `openid profile email ${OPENAI_REQUIRED_PLAN_SCOPE} offline_access`;
      const connected = await app.connectChatGPTOAuth();
      expect(connected.ok).toBe(true);
      expect(await credentials.getApiKey()).toBeNull();
      expect(await credentials.getOAuthSession!()).toMatchObject({
        clientId: 'oaiapp_registered',
        accountSubject: 'acct-primary',
      });

      // 3. Re-auth returning a different client_id must be rejected without clobbering the active session
      returnClientId = true;
      callbackClientId = 'oaiapp_impostor';
      const wrongClient = await app.connectChatGPTOAuth();
      expect(wrongClient).toEqual({
        ok: false,
        message: 'OpenAI returned a different client ID than the one used to start sign-in.',
      });
      expect(await credentials.getOAuthSession!()).toMatchObject({
        clientId: 'oaiapp_registered',
        accountSubject: 'acct-primary',
      });

      // 4. Re-auth returning a different account subject for the same client must be rejected
      callbackClientId = 'oaiapp_registered';
      tokenSubject = 'acct-different-user';
      const wrongSubject = await app.connectChatGPTOAuth();
      expect(wrongSubject.ok).toBe(false);
      expect(await credentials.getOAuthSession!()).toMatchObject({
        clientId: 'oaiapp_registered',
        accountSubject: 'acct-primary',
      });

      // 5. Sign-out retains the registered clientId so re-signing in reuses it instead of dynamic_agent_client
      let seenAuthClientId = '';
      onOpenBrowserUrl = (url: string) => {
        const parsed = new URL(url);
        lastNonce = parsed.searchParams.get('nonce') ?? '';
        seenAuthClientId = parsed.searchParams.get('client_id') ?? '';
        queueMicrotask(() => {
          resolveCallback?.({ code: 'auth-code-2', state: currentState, clientId: 'oaiapp_registered' });
        });
      };
      await app.disconnectAI();
      tokenSubject = 'acct-primary';
      const reconnected = await app.connectChatGPTOAuth();
      expect(reconnected.ok).toBe(true);
      expect(seenAuthClientId).toBe('oaiapp_registered');
    } finally {
      onOpenBrowserUrl = null;
    }
  });

  it('prevents an in-flight OAuth sign-in from overwriting a newer API key choice', async () => {
    clearOAuthJwksCache();
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k-race', alg: 'RS256', use: 'sig' };
    const encodePart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signIdToken = (claims: Record<string, unknown>) => {
      const signingInput = `${encodePart({ alg: 'RS256', typ: 'JWT', kid: 'k-race' })}.${encodePart(claims)}`;
      const sig = createSign('RSA-SHA256').update(signingInput).sign(privateKey).toString('base64url');
      return `${signingInput}.${sig}`;
    };

    let lastNonce = '';
    let currentState = '';
    let resolveCallback: ((result: { code: string; state: string; clientId?: string }) => void) | null = null;
    let releaseTokenExchange!: (response: Response) => void;
    let returnToForeground!: () => void;
    const waitForOAuthForeground = vi.fn(() => new Promise<void>(resolve => { returnToForeground = resolve; }));

    const loopbackAuth: LoopbackAuthPort = {
      listen: async ({ expectedState }) => {
        currentState = expectedState;
        return {
          port: 49152,
          callback: new Promise(resolve => { resolveCallback = resolve; }),
          close: async () => {},
        };
      },
    };
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async url => {
      if (url === OPENAI_JWKS_URI) return Response.json({ keys: [jwk] });
      if (url === OPENAI_TOKEN_ENDPOINT) {
        return new Promise<Response>(resolve => { releaseTokenExchange = resolve; });
      }
      throw new Error(`Unexpected fetch URL: ${String(url)}`);
    });

    const { app, credentials } = await open({ loopbackAuth, aiFetch, waitForOAuthForeground });
    onOpenBrowserUrl = (url: string) => {
      lastNonce = new URL(url).searchParams.get('nonce') ?? '';
      queueMicrotask(() => {
        resolveCallback?.({ code: 'auth-code-race', state: currentState, clientId: 'oaiapp_race' });
      });
    };

    try {
      const pendingSignIn = app.connectChatGPTOAuth();
      await vi.waitFor(() => expect(waitForOAuthForeground).toHaveBeenCalledOnce());
      expect(aiFetch).not.toHaveBeenCalledWith(OPENAI_TOKEN_ENDPOINT, expect.anything());
      returnToForeground();
      await vi.waitFor(() => expect(aiFetch).toHaveBeenCalledWith(OPENAI_TOKEN_ENDPOINT, expect.anything()));

      // User saves an API key while OAuth exchange is still in flight
      await app.saveApiKey('sk-proj-winner-key-4321');

      const nowSec = Math.floor(Date.now() / 1000);
      releaseTokenExchange(Response.json({
        access_token: 'late-oauth-token',
        refresh_token: 'late-oauth-refresh',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: `openid ${OPENAI_REQUIRED_PLAN_SCOPE}`,
        id_token: signIdToken({
          iss: OPENAI_ISSUER,
          aud: 'oaiapp_race',
          sub: 'acct-race',
          nonce: lastNonce,
          iat: nowSec - 5,
          exp: nowSec + 600,
        }),
      }));

      const outcome = await pendingSignIn;
      expect(outcome.ok).toBe(false);
      expect(await credentials.getApiKey()).toBe('sk-proj-winner-key-4321');
      expect(await credentials.getOAuthSession!()).toBeNull();
    } finally {
      onOpenBrowserUrl = null;
    }
  });

  it('prevents a delayed API-key read from sending an OpenAI POST after sign-out', async () => {
    const aiFetch = vi.fn<typeof globalThis.fetch>();
    let releaseKeyRead!: (value: string | null) => void;
    const baseStore = createMemoryCredentialStore();
    let delayReads = false;
    const credentials = {
      ...baseStore,
      getApiKey: async () => {
        if (!delayReads) return baseStore.getApiKey();
        delayReads = false;
        return new Promise<string | null>(resolve => { releaseKeyRead = resolve; });
      },
    };
    const { app } = await open({ credentials, aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await app.saveApiKey('sk-proj-test-key-1111');

    // connectedProvider() reads key once via aiConnection(); next read inside OpenAIResponsesProvider hangs
    const origGetApiKey = credentials.getApiKey;
    let callCount = 0;
    credentials.getApiKey = async () => {
      callCount += 1;
      if (callCount === 2) {
        delayReads = true;
      }
      return origGetApiKey();
    };

    const pendingCapture = capture(app);
    await vi.waitFor(() => expect(callCount).toBe(2));

    await app.disconnectAI();
    releaseKeyRead('sk-proj-test-key-1111');

    await expect(pendingCapture).rejects.toMatchObject({ code: 'not_connected' });
    expect(aiFetch).not.toHaveBeenCalled();
  });

  it('keeps manual AI draft quantity edits intact when subsequent clarifications are replayed', async () => {
    const scaleQuestion: MealExtraction['clarifying_questions'][number] = {
      id: 'size',
      topic: 'portion',
      label: 'Portion size?',
      options: [
        { id: 'double', label: 'Double', effect: { kind: 'scale_item', targetItemIndex: 0, multiplier: 2 } },
        { id: 'normal', label: 'Normal', effect: { kind: 'none' } },
      ],
    };
    const customAi = {
      completeJson: vi.fn<AIProvider['completeJson']>().mockResolvedValue({
        items: [{ query: 'roti', display_name: 'Roti', prep_state: 'cooked', amount: 2, unit: 'roti', portion_certainty: 'stated' }],
        clarifying_questions: [scaleQuestion, question],
      }),
    };
    const { app } = await open({ aiProviderFactory: () => customAi });
    await connect(app);
    await capture(app);

    await app.answerDraftQuestion('size', 'double');
    expect(app.getActiveDraft()?.proposal.items[0]?.quantity.amount).toBe(4);

    // User manually corrects roti to 3
    const rotiUnit = app.getActiveDraft()!.proposal.items[0]!.quantity.unit;
    app.updateDraftItemQuantity(0, { amount: 3, unit: rotiUnit });
    expect(app.getActiveDraft()?.proposal.items[0]?.quantity.amount).toBe(3);

    // Answering another clarification must NOT re-multiply 3 into 6
    await app.answerDraftQuestion('fat', 'ghee');
    expect(app.getActiveDraft()?.proposal.items[0]?.quantity.amount).toBe(3);
  });

  it('blocks new AI captures while disconnectAI credential deletion is still in flight', async () => {
    const aiFetch = vi.fn<typeof globalThis.fetch>();
    let releaseClear!: () => void;
    const baseStore = createMemoryCredentialStore();
    const credentials = {
      ...baseStore,
      clearApiKey: async () => {
        await new Promise<void>(resolve => { releaseClear = resolve; });
        await baseStore.clearApiKey();
      },
    };
    const { app } = await open({ credentials, aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await app.saveApiKey('sk-proj-pending-signout-8888');

    const pendingSignOut = app.disconnectAI();
    // Capture while clearApiKey() is still suspended must be rejected without sending a POST
    await expect(capture(app)).rejects.toMatchObject({ code: 'not_connected' });
    expect(aiFetch).not.toHaveBeenCalled();

    releaseClear();
    await pendingSignOut;
  });

  it('auto-upgrades retired GPT-5 preferences, loads live /v1/models with remote manifest defaults, and clears cache on sign-out', async () => {
    const recentCreated = Math.floor(Date.now() / 1000) - 5 * 86_400;
    const staleCreated = Math.floor(Date.now() / 1000) - 90 * 86_400;
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
      models: [
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', description: 'Most capable flagship model.', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
        { slug: 'gpt-6.2-terra', display_name: 'GPT-6.2 Terra', description: 'Fast visual everyday model.', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
        { slug: 'gpt-6-text-only', display_name: 'GPT-6 Text', visibility: 'list', input_modalities: ['text'], created: recentCreated },
        { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6 Luna', visibility: 'list', input_modalities: ['text', 'image'], created: staleCreated },
      ],
    }));
    const aiModelManifestFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
      schema_version: 1,
      max_model_age_days: 60,
      preferred_models: ['gpt-6.2-terra'],
      preferred_tiers: ['terra', 'sol', 'luna'],
      deprioritized_tiers: ['astra', 'pro'],
      hidden_models: [],
      vision_models: ['gpt-6.3-astra', 'gpt-6.2-terra'],
      model_release_dates: {},
    }));
    const { app, credentials } = await open({ aiFetch, aiModelManifestFetch, aiProviderFactory: undefined });
    await app.deps.userDb.runAsync(
      "INSERT INTO preferences(key,value_json,updated_at) VALUES('aiModel','\"gpt-5-mini\"','2026-11-23')",
    );
    expect((await app.getPreferences()).aiModel).toBe('gpt-6.2-sol');
    await expect(app.setAIModel('gpt-5-mini')).rejects.toThrow(/retired/i);

    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({ accessToken: 'oauth-live-token', clientId: 'oaiapp_live' });
    const models = await app.refreshAvailableAIModels();
    // Non-vision (gpt-6-text-only) and >2 months old (gpt-5.6-luna) are excluded
    expect(models.map(m => m.id)).toEqual(['gpt-6.3-astra', 'gpt-6.2-terra']);
    // Unpinned default automatically picks the remote manifest's preferred model instead of flagship Astra
    expect(await app.getAIStatus()).toMatchObject({
      mode: 'chatgpt_oauth',
      model: 'gpt-6.2-terra',
      modelPinnedByUser: false,
      modelsState: 'loaded',
      modelsError: null,
      models: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', description: 'Most capable flagship model.', supportsVision: true },
        { id: 'gpt-6.2-terra', label: 'GPT-6.2 Terra', description: 'Fast visual everyday model.', supportsVision: true },
      ],
    });
    // Cached per credential generation
    await app.refreshAvailableAIModels();
    expect(aiFetch).toHaveBeenCalledTimes(1);
    expect(aiModelManifestFetch).toHaveBeenCalledTimes(1);

    // Explicitly pinning Astra preserves the user's choice across forced refreshes (with fresh Response bodies)
    await app.setAIModel('gpt-6.3-astra');
    expect((await app.getPreferences()).aiModelPinnedByUser).toBe(true);
    await app.refreshAvailableAIModels({ force: true });
    expect(await app.getAIStatus()).toMatchObject({
      model: 'gpt-6.3-astra',
      modelPinnedByUser: true,
      modelsState: 'loaded',
    });

    // Returning to automatic selection clears the pin and adopts the manifest default immediately
    await app.resetAIModelToAuto();
    expect(await app.getAIStatus()).toMatchObject({
      model: 'gpt-6.2-terra',
      modelPinnedByUser: false,
    });

    // Same-mode credential switch advances credentialGeneration and invalidates cache
    const genBefore = (await app.getAIStatus()).credentialGeneration;
    await app.saveApiKey('sk-proj-account-b-1234');
    const statusAfterKey = await app.getAIStatus();
    expect(statusAfterKey.credentialGeneration).toBeGreaterThan(genBefore);
    expect(statusAfterKey.modelsState).toBe('idle');
    expect(statusAfterKey.models).toEqual([]);

    await app.disconnectAI();
    expect((await app.getAIStatus()).models.map(m => m.id)).toEqual(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra']);
  });

  it('preserves legacy non-retired aiModel upgrades, protects pins across temporary exclusion, and blocks inference on empty catalogs', async () => {
    const recentCreated = Math.floor(Date.now() / 1000) - 5 * 86_400;
    let mode: 'full' | 'no-astra' | 'empty' = 'full';
    let postedModel: string | null = null;
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      if (url === 'https://api.openai.com/v1/models') {
        if (mode === 'empty') {
          return Response.json({ models: [] });
        }
        return Response.json({
          models: mode === 'full'
            ? [
                { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
                { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
              ]
            : [
                { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
              ],
        });
      }
      if (url === 'https://api.openai.com/v1/responses') {
        postedModel = (JSON.parse(String(init?.body)) as { model: string }).model;
        return new Response(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: JSON.stringify({ name: 'Oats', brand: null, basis: 'per_100g', serving_g: 40, serving_ml: null, kcal: 380, protein_g: 13, carbs_g: 66, fat_g: 7, fiber_g: 10, sugar_g: 1, sat_fat_g: 1, sodium_mg: 2 }) })}\n\ndata: ${JSON.stringify({ type: 'response.completed' })}\n\n`,
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      throw new Error(`Unexpected URL ${String(url)}`);
    });

    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    // Legacy database row with `aiModel` and NO `aiModelPinnedByUser` key (upgrade from older version)
    await app.deps.userDb.runAsync(
      "INSERT INTO preferences(key,value_json,updated_at) VALUES('aiModel','\"gpt-6.3-astra\"','2026-12-20')",
    );
    expect(await app.getPreferences()).toMatchObject({ aiModel: 'gpt-6.3-astra', aiModelPinnedByUser: true });

    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({ accessToken: 'oauth-upgrade-token', clientId: 'oaiapp_upg' });
    await app.refreshAvailableAIModels();
    // Upgrade preserved user's Astra choice
    expect((await app.getAIStatus()).model).toBe('gpt-6.3-astra');

    // Temporary account/catalog exclusion uses eligible fallback in-memory WITHOUT erasing the saved Astra pin
    mode = 'no-astra';
    await app.refreshAvailableAIModels({ force: true });
    expect((await app.getAIStatus()).model).toBe('gpt-6.2-sol');
    expect(await app.getPreferences()).toMatchObject({ aiModel: 'gpt-6.3-astra', aiModelPinnedByUser: true });
    await app.extractLabelFromImage('data:image/png;base64,aGVsbG8=');
    expect(postedModel).toBe('gpt-6.2-sol');

    // Switching back to a catalog containing Astra restores the saved pin automatically
    mode = 'full';
    await app.refreshAvailableAIModels({ force: true });
    expect((await app.getAIStatus()).model).toBe('gpt-6.3-astra');

    // Empty live catalog refuses direct inference even if a subsequent refresh hits a transient network error
    mode = 'empty';
    await app.refreshAvailableAIModels({ force: true });
    expect((await app.getAIStatus()).modelsState).toBe('empty');
    postedModel = null;
    await expect(app.extractLabelFromImage('data:image/png;base64,aGVsbG8=')).rejects.toMatchObject({
      name: 'AIError',
      code: 'plan_ineligible',
    });
    expect(postedModel).toBeNull();
  });

  it('aborts in-flight OAuth token refresh on consent withdrawal, blocks inference during Replace, and never sticks picker on loading', async () => {
    const recentCreated = Math.floor(Date.now() / 1000) - 5 * 86_400;
    let releaseTokenRefresh!: (res: Response) => void;
    let tokenRefreshSignal: AbortSignal | undefined;
    let responsesCalled = 0;
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      if (url === OPENAI_TOKEN_ENDPOINT) {
        tokenRefreshSignal = init?.signal ?? undefined;
        return new Promise<Response>(resolve => { releaseTokenRefresh = resolve; });
      }
      if (url === 'https://api.openai.com/v1/models') {
        return Response.json({
          models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated }],
        });
      }
      if (url === 'https://api.openai.com/v1/responses') {
        responsesCalled += 1;
        return new Response(null, { status: 500 });
      }
      throw new Error(`Unexpected URL ${String(url)}`);
    });

    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({
      accessToken: 'expired-access-token',
      refreshToken: 'original-refresh-token',
      expiresAtMs: Date.now() - 10_000,
      clientId: 'oaiapp_abort',
    });

    // Start discovery with expired token -> starts OAuth token refresh -> withdraw consent before token responds
    const pendingDiscovery = app.refreshAvailableAIModels();
    await vi.waitFor(() => expect(releaseTokenRefresh).toBeDefined());
    expect(tokenRefreshSignal?.aborted).toBe(false);
    await app.setAIConsent(false);
    expect(tokenRefreshSignal?.aborted).toBe(true);
    releaseTokenRefresh(Response.json({
      token_type: 'Bearer',
      access_token: 'rotated-should-not-save',
      refresh_token: 'rotated-refresh-token',
      expires_in: 3600,
    }));
    await pendingDiscovery;

    // Withdrawing consent prevented credential rotation AND did not leave modelsState stuck in 'loading'
    expect((await credentials.getOAuthSession?.())?.accessToken).toBe('expired-access-token');
    expect((await app.getAIStatus()).modelsState).toBe('idle');

    // Failed manifest fetch marks manifestNeedsRefresh so the next ordinary refresh retries the manifest
    // (both on cold cache AND after a failed forced refresh while a prior manifest is still within TTL)
    let manifestAttempt = 0;
    const { app: retryApp, credentials: retryCreds } = await open({
      aiFetch,
      aiModelManifestFetch: vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        manifestAttempt += 1;
        if (manifestAttempt === 1 || manifestAttempt === 3) return new Response(null, { status: 503 });
        return Response.json({
          schema_version: 1,
          preferred_models: ['gpt-6.2-sol'],
          preferred_tiers: ['sol'],
          deprioritized_tiers: ['astra'],
          hidden_models: [],
          non_vision_models: [],
          vision_models: [],
          model_release_dates: {},
        });
      }),
      aiProviderFactory: undefined,
    });
    await retryApp.setAIConsent(true);
    await retryCreds.setOAuthSession?.({ accessToken: 'retry-token', clientId: 'oaiapp_retry' });
    await retryApp.refreshAvailableAIModels();
    expect(manifestAttempt).toBe(1);
    await retryApp.refreshAvailableAIModels();
    expect(manifestAttempt).toBe(2);
    // Once manifest succeeded, subsequent ordinary refresh uses cache without re-fetching manifest
    await retryApp.refreshAvailableAIModels();
    expect(manifestAttempt).toBe(2);
    // Forced refresh fails (attempt 3) while prior manifest is within TTL -> next ordinary refresh retries (attempt 4)
    await retryApp.refreshAvailableAIModels({ force: true });
    expect(manifestAttempt).toBe(3);
    await retryApp.refreshAvailableAIModels();
    expect(manifestAttempt).toBe(4);
    // After recovery, subsequent ordinary refresh uses cache again
    await retryApp.refreshAvailableAIModels();
    expect(manifestAttempt).toBe(4);

    // Re-grant consent with valid token, verify picker loads cleanly, then verify Replace blocks inference mid-reset
    await credentials.setOAuthSession?.({
      accessToken: 'fresh-access-token',
      refreshToken: 'fresh-refresh-token',
      expiresAtMs: Date.now() + 3_600_000,
      clientId: 'oaiapp_abort',
    });
    await app.setAIConsent(true);
    await app.refreshAvailableAIModels();
    expect((await app.getAIStatus()).modelsState).toBe('loaded');

    // Withdraw consent while a forced refresh is in-flight, then re-grant consent -> must NOT stick on loading
    let releaseManifest!: (res: Response) => void;
    const { app: app2, credentials: cred2 } = await open({
      aiFetch,
      aiModelManifestFetch: vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
        new Promise<Response>(resolve => { releaseManifest = resolve; }),
      ),
      aiProviderFactory: undefined,
    });
    await app2.setAIConsent(true);
    await cred2.setOAuthSession?.({ accessToken: 'valid-token', clientId: 'oaiapp_2' });
    const pending2 = app2.refreshAvailableAIModels();
    await vi.waitFor(() => expect(releaseManifest).toBeDefined());
    await app2.setAIConsent(false);
    expect((await app2.getAIStatus()).modelsState).toBe('idle');
    releaseManifest(Response.json({ schema_version: 1 }));
    await pending2;

    // Block new inference during Replace restore while waiting on an in-flight pack op
    const backup = await app.exportJson();
    let releasePack!: () => void;
    const stalledPack = new Promise<void>(resolve => { releasePack = resolve; });
    const packOpField = (app as unknown as { packOpChains: Map<string, Promise<unknown>> }).packOpChains;
    packOpField.set('stall', stalledPack);
    const pendingReplace = app.restoreJson(backup, 'replace');
    await expect(app.extractLabelFromImage('data:image/png;base64,aGVsbG8=')).rejects.toMatchObject({
      name: 'AIError',
      code: 'refusal',
    });
    expect(responsesCalled).toBe(0);
    releasePack();
    packOpField.delete('stall');
    await pendingReplace;
  });

  it('aborts pending discovery on consent withdrawal or Replace restore and prevents older manifests from clobbering newer caches', async () => {
    const recentCreated = Math.floor(Date.now() / 1000) - 5 * 86_400;
    let releaseManifest1!: (res: Response) => void;
    let releaseManifest2!: (res: Response) => void;
    let manifestCall = 0;
    const manifestSignals: AbortSignal[] = [];
    const aiModelManifestFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      manifestCall += 1;
      if (init?.signal) manifestSignals.push(init.signal);
      if (manifestCall === 1) return new Promise<Response>(resolve => { releaseManifest1 = resolve; });
      if (manifestCall === 2) return new Promise<Response>(resolve => { releaseManifest2 = resolve; });
      return new Promise<Response>(() => {});
    });
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
      models: [
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
        { slug: 'gpt-6.2-terra', display_name: 'GPT-6.2 Terra', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated },
      ],
    }));

    const { app, credentials } = await open({ aiFetch, aiModelManifestFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({ accessToken: 'oauth-race-token', clientId: 'oaiapp_race' });

    // Two overlapping forced refreshes: newer manifest #2 resolves first with gpt-6.2-terra,
    // slower older manifest #1 resolves later with gpt-6.3-astra and MUST NOT clobber #2.
    const r1 = app.refreshAvailableAIModels({ force: true });
    await vi.waitFor(() => expect(releaseManifest1).toBeDefined());
    const r2 = app.refreshAvailableAIModels({ force: true });
    await vi.waitFor(() => expect(releaseManifest2).toBeDefined());

    releaseManifest2(Response.json({
      schema_version: 1,
      preferred_models: ['gpt-6.2-terra'],
      preferred_tiers: ['terra', 'sol'],
      deprioritized_tiers: ['astra'],
      hidden_models: [],
      vision_models: [],
      model_release_dates: {},
    }));
    await r2;
    expect((await app.getAIStatus()).model).toBe('gpt-6.2-terra');

    releaseManifest1(Response.json({
      schema_version: 1,
      preferred_models: ['gpt-6.3-astra'],
      preferred_tiers: ['astra'],
      deprioritized_tiers: [],
      hidden_models: [],
      vision_models: [],
      model_release_dates: {},
    }));
    await r1;
    // Cached refresh still uses manifest #2 (gpt-6.2-terra), not clobbered by older #1
    await app.refreshAvailableAIModels();
    expect((await app.getAIStatus()).model).toBe('gpt-6.2-terra');

    // Withdrawing consent aborts in-flight manifest discovery immediately and leaves preferences untouched
    const r3 = app.refreshAvailableAIModels({ force: true });
    await vi.waitFor(() => expect(manifestSignals.length).toBe(3));
    expect(manifestSignals[2]!.aborted).toBe(false);
    await app.setAIConsent(false);
    expect(manifestSignals[2]!.aborted).toBe(true);
    await r3;
    expect((await app.getPreferences()).aiConsentAccepted).toBe(false);
    expect((await app.getPreferences()).aiModel).toBe('gpt-6.2-terra');
  });

  it('reconciles aiModel atomically without undoing concurrent preference edits, and reconciles before direct inference and after restore', async () => {
    let releaseFirstModels!: (response: Response) => void;
    let postedModel: string | null = null;
    const recentCreated = Math.floor(Date.now() / 1000) - 5 * 86_400;
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      if (url === 'https://api.openai.com/v1/models') {
        if (!releaseFirstModels) {
          return new Promise<Response>(resolve => { releaseFirstModels = resolve; });
        }
        return Response.json({
          models: [{ slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated }],
        });
      }
      if (url === 'https://api.openai.com/v1/responses') {
        const body = JSON.parse(String(init?.body)) as { model: string };
        postedModel = body.model;
        const payload = JSON.stringify({
          name: 'Oats', brand: null, basis: 'per_100g', serving_g: 40, serving_ml: null,
          kcal: 380, protein_g: 13, carbs_g: 66, fat_g: 7, fiber_g: 10, sugar_g: 1, sat_fat_g: 1, sodium_mg: 2,
        });
        return new Response(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: payload })}\n\ndata: ${JSON.stringify({ type: 'response.completed' })}\n\n`,
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        );
      }
      throw new Error(`Unexpected URL ${String(url)}`);
    });

    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({ accessToken: 'oauth-token-1', clientId: 'oaiapp_1' });

    // Start refresh, then change weightUnit concurrently before refresh resolves
    const pendingRefresh = app.refreshAvailableAIModels();
    await vi.waitFor(() => expect(releaseFirstModels).toBeDefined());
    await app.updatePreferences({ weightUnit: 'lb' });

    releaseFirstModels(Response.json({
      models: [{ slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'list', input_modalities: ['text', 'image'], created: recentCreated }],
    }));
    await pendingRefresh;

    // Atomic reconciliation updated aiModel to gpt-6-luna WITHOUT reverting weightUnit
    expect(await app.getPreferences()).toMatchObject({
      aiModel: 'gpt-6-luna',
      aiConsentAccepted: true,
      weightUnit: 'lb',
    });

    // Replace restore resets preferences & consent; discovery does not mutate while consent is off,
    // and re-accepting consent reconciles cleanly
    const backup = await app.exportJson();
    await app.restoreJson(backup, 'replace');
    expect(await app.getPreferences()).toMatchObject({ aiModel: 'gpt-6.2-sol', aiConsentAccepted: false });
    await app.refreshAvailableAIModels();
    expect((await app.getPreferences()).aiModel).toBe('gpt-6.2-sol');
    await app.setAIConsent(true);
    await app.refreshAvailableAIModels();
    expect((await app.getPreferences()).aiModel).toBe('gpt-6-luna');

    // Direct inference without visiting Settings reconciles to gpt-6-luna before POST /v1/responses
    await app.saveApiKey('sk-proj-direct-infer-5555');
    await app.setAIConsent(true);
    await app.extractLabelFromImage('data:image/png;base64,aGVsbG8=');
    expect(postedModel).toBe('gpt-6-luna');
  });

  it('prevents older overlapping forced refreshes from clobbering newer catalogs and surfaces catalog errors safely', async () => {
    let releaseFirst!: (response: Response) => void;
    let releaseSecond!: (response: Response) => void;
    let callNum = 0;
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      callNum += 1;
      if (callNum === 1) return new Promise<Response>(resolve => { releaseFirst = resolve; });
      if (callNum === 2) return new Promise<Response>(resolve => { releaseSecond = resolve; });
      return new Response(null, { status: 403 });
    });
    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({ accessToken: 'oauth-token-overlap', clientId: 'oaiapp_overlap' });

    const first = app.refreshAvailableAIModels({ force: true });
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    const second = app.refreshAvailableAIModels({ force: true });
    await vi.waitFor(() => expect(releaseSecond).toBeDefined());

    releaseSecond(Response.json({
      models: [{ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', visibility: 'list', input_modalities: ['text', 'image'] }],
    }));
    await second;
    expect((await app.getAIStatus()).models.map(m => m.id)).toEqual(['gpt-6.2-astra']);

    // Older refresh resolves later — must NOT overwrite newer catalog or selected model
    releaseFirst(Response.json({
      models: [{ slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', visibility: 'list', input_modalities: ['text', 'image'] }],
    }));
    await first;
    expect((await app.getAIStatus()).models.map(m => m.id)).toEqual(['gpt-6.2-astra']);
    expect((await app.getPreferences()).aiModel).toBe('gpt-6.2-astra');

    // 403 surfaces error state instead of unverified fallback options
    await app.refreshAvailableAIModels({ force: true });
    expect(await app.getAIStatus()).toMatchObject({
      modelsState: 'error',
      models: [],
    });
    expect((await app.getAIStatus()).modelsError).toBeTruthy();

    // SecureStore failure during refresh does not throw an unhandled rejection
    const failingStore = {
      ...createMemoryCredentialStore(),
      getOAuthSession: async () => { throw new Error('Keystore locked'); },
    };
    const { app: failingApp } = await open({ credentials: failingStore, aiFetch, aiProviderFactory: undefined });
    await failingApp.setAIConsent(true);
    await expect(failingApp.refreshAvailableAIModels()).resolves.toBeInstanceOf(Array);
  });

  it('surfaces ChatGPT plan eligibility 403 errors cleanly without suggesting reconnect or refreshing OAuth tokens', async () => {
    const requestedUrls: string[] = [];
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async url => {
      requestedUrls.push(String(url));
      return Response.json(
        { error: { code: 'subscription_sharing_user_not_eligible', message: 'secret workspace detail' } },
        { status: 403 },
      );
    });
    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({
      accessToken: 'oauth-ineligible-plan',
      refreshToken: 'rt_must_not_refresh',
      clientId: 'oaiapp_ineligible',
      expiresAtMs: Date.now() + 600_000,
    });

    await app.refreshAvailableAIModels({ force: true });
    const status = await app.getAIStatus();
    expect(status).toMatchObject({ mode: 'chatgpt_oauth', modelsState: 'error', models: [] });
    expect(status.modelsError).toMatch(/ChatGPT plan or workspace/i);
    expect(status.modelsError).toMatch(/manual entry/i);
    expect(status.modelsError).not.toMatch(/reconnect|expired/i);
    expect(status.modelsError).not.toContain('secret workspace detail');

    const captureErr: unknown = await app.captureMealWithAI({ text: '2 eggs and toast', meal: 'Breakfast', date: DATE }).catch(error => error);
    expect(captureErr).toBeInstanceOf(AIError);
    if (!(captureErr instanceof AIError)) throw new Error('Expected AIError');
    expect(captureErr).toMatchObject({ code: 'plan_ineligible' });
    expect(captureErr.message).toMatch(/ChatGPT plan or workspace/i);
    expect(captureErr.message).toMatch(/manual entry/i);
    expect(captureErr.message).not.toMatch(/reconnect|renew/i);
    expect(requestedUrls).not.toContain(OPENAI_TOKEN_ENDPOINT);
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
  });

  it('never contacts OpenAI for model discovery when AI consent is off (including after Replace restore)', async () => {
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      models: [{ slug: 'gpt-6.1-terra', display_name: 'GPT-6.1 Terra', visibility: 'list', input_modalities: ['text', 'image'] }],
    }));
    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await credentials.setOAuthSession?.({ accessToken: 'oauth-consent-check', clientId: 'oaiapp_consent' });

    // Consent starts false: neither passive nor forced refresh may contact OpenAI.
    await app.refreshAvailableAIModels();
    await app.refreshAvailableAIModels({ force: true });
    expect(aiFetch).not.toHaveBeenCalled();

    // Granting consent allows discovery; Replace restore clears consent again.
    await app.setAIConsent(true);
    await app.refreshAvailableAIModels();
    expect(aiFetch).toHaveBeenCalledTimes(1);

    const backup = await app.exportJson();
    await app.restoreJson(backup, 'replace');
    expect((await app.getPreferences()).aiConsentAccepted).toBe(false);

    // Forced refresh with consent off must NOT hit the network.
    await app.refreshAvailableAIModels({ force: true });
    expect(aiFetch).toHaveBeenCalledTimes(1);

    // Re-granting consent allows forced refresh again.
    await app.setAIConsent(true);
    await app.refreshAvailableAIModels({ force: true });
    expect(aiFetch).toHaveBeenCalledTimes(2);
  });

  it('does not refresh OAuth token or retry model discovery when a delayed 401 arrives after Replace revokes consent', async () => {
    let release401!: (response: Response) => void;
    const requestedUrls: string[] = [];
    const aiFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async url => {
      requestedUrls.push(String(url));
      if (String(url).includes('/v1/models') && !release401) {
        return new Promise<Response>(resolve => { release401 = resolve; });
      }
      return Response.json({ models: [] });
    });

    const { app, credentials } = await open({ aiFetch, aiProviderFactory: undefined });
    await app.setAIConsent(true);
    await credentials.setOAuthSession?.({
      accessToken: 'oauth-expired-soon',
      refreshToken: 'rt_should_not_be_used',
      clientId: 'oaiapp_delayed401',
    });

    const inFlight = app.refreshAvailableAIModels();
    await vi.waitFor(() => expect(release401).toBeDefined());

    // Replace restore clears aiConsentAccepted to false before the 401 returns
    const backup = await app.exportJson();
    await app.restoreJson(backup, 'replace');
    expect((await app.getPreferences()).aiConsentAccepted).toBe(false);

    release401(new Response(null, { status: 401 }));
    await inFlight;

    // Must NOT call OAuth token refresh or retry GET /v1/models after consent was revoked
    expect(requestedUrls).toEqual(['https://api.openai.com/v1/models']);
  });

  it('prevents a stale pack install started before Wipe from repopulating packs afterwards', async () => {
    const { app } = await open({});
    const genBeforeWipe = app.getDataResetGeneration();

    await app.deleteLocalData();
    expect(await app.listPacks()).toEqual([]);

    const packPath = resolve('assets/packs/custom-home-pack.octpack.sqlite');
    const packDb = createNodeSqliteDriver(packPath, { readOnly: true });
    await expect(
      app.installPack(packDb, packPath, 100, {
        preserveExistingSettings: true,
        expectedResetGeneration: genBeforeWipe,
      }),
    ).rejects.toThrow(/Download cancelled/i);
    expect(await app.listPacks()).toEqual([]);
  });

  it('auto-saves finalized AI estimates as custom foods without creating meal templates, deduplicating and reverting on Undo', async () => {
    const burritoAi = {
      completeJson: vi.fn<AIProvider['completeJson']>().mockResolvedValue({
        items: [{
          query: 'Taco Bell Boss Burrito',
          display_name: 'Taco Bell Boss Burrito',
          prep_state: 'prepared',
          amount: 1,
          unit: 'burrito',
          portion_certainty: 'estimated',
          estimate_range: { min_g: 250, max_g: 450 },
          estimated_fallback_per_100g: { kcal: 190, protein_g: 9, carbs_g: 22, fat_g: 7, fiber_g: 2 },
        }],
        clarifying_questions: [],
      }),
    };
    const { app: burritoApp } = await open({ aiProviderFactory: () => burritoAi });
    await connect(burritoApp);
    await burritoApp.captureMealWithAI({ text: 'Taco Bell Boss Burrito', meal: 'Lunch', date: DATE });
    await burritoApp.confirmActiveDraft('burrito-1');

    // Saved as a permanent custom food with serving_g = 450
    const customFoods = await burritoApp.deps.library.listCustomFoods();
    expect(customFoods).toHaveLength(1);
    expect(customFoods[0]).toMatchObject({ name: 'Taco Bell Boss Burrito', serving_g: 450, provenance_kind: 'ai_estimate' });
    // Searchable immediately under Yours
    const found = await burritoApp.search('Boss Burrito');
    expect(found.yours[0]?.food.id).toBe(customFoods[0]!.id);

    // Undo deletes both the diary entry and the auto-saved custom food
    await burritoApp.undo();
    expect((await burritoApp.day(DATE)).totals.entryCount).toBe(0);
    expect(await burritoApp.deps.library.listCustomFoods()).toHaveLength(0);

    await burritoApp.captureMealWithAI({ text: 'Taco Bell Boss Burrito', meal: 'Lunch', date: DATE });
    await burritoApp.confirmActiveDraft('burrito-2');
    const [pinnedEstimate] = await burritoApp.deps.library.listCustomFoods();
    await burritoApp.toggleFoodPin(pinnedEstimate!, true);
    await burritoApp.undo();
    expect(await burritoApp.deps.library.listCustomFoods()).toEqual([pinnedEstimate]);

    await burritoApp.savePersonalUnit(pinnedEstimate!, { label: 'burrito', grams: 300, ml: null });
    await burritoApp.captureMealWithAI({ text: 'Taco Bell Boss Burrito', meal: 'Lunch', date: DATE });
    await burritoApp.confirmActiveDraft('burrito-3');
    expect(await burritoApp.deps.library.listCustomFoods()).toEqual([pinnedEstimate]);

    expect(await burritoApp.listMealTemplates()).toEqual([]);
  });

  it('revises only targeted items, then logs the last draft once without touching templates', async () => {
    const { app, ai } = await open();
    await connect(app);
    await capture(app);
    app.updateDraftItemQuantity(1, { amount: 165, unit: 'g' });
    const manual = app.getActiveDraft()!.proposal.items[1]!;
    const saved = await app.saveActiveDraftAsMeal('Lunch at home');
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
    ai.completeJson.mockResolvedValueOnce({ portions: [{ index: 0, amount: 1, unit: 'roti' }], remove: [], additions: '' });
    const first = await app.reviseActiveDraft('One roti, not two');
    expect(first.items[0]?.quantity.amount).toBe(1);
    expect(first.items[1]).toEqual(manual);
    ai.completeJson.mockResolvedValueOnce({ portions: [], remove: [], additions: 'a cup of curd' })
      .mockResolvedValueOnce({ items: [{
        query: 'curd', display_name: 'Curd', prep_state: 'prepared', amount: 1, unit: 'cup', portion_certainty: 'stated',
        estimated_fallback_per_100g: { kcal: 60, protein_g: 4, carbs_g: 5, fat_g: 3, fiber_g: null },
      }], clarifying_questions: [] });
    const final = await app.reviseActiveDraft('Add a cup of curd');
    expect(final.items.slice(0, 2)).toEqual(first.items);
    expect(final.items).toHaveLength(3);
    expect(final.manual_quantities?.[1]).toEqual(manual.quantity);
    expect(app.getActiveDraft()).toMatchObject({ meal: 'Lunch', date: DATE });
    expect(app.getActiveDraft()?.turns.map(t => t.text)).toEqual(['2 roti and 100 g dal', 'One roti, not two', 'Add a cup of curd']);
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
    const [a, b] = await Promise.all([app.confirmActiveDraft(), app.confirmActiveDraft()]);
    expect(a).toEqual(b);
    expect(a.map(row => row.quantity)).toEqual(final.items.map(row => row.quantity));
    expect((await app.day(DATE)).totals).toMatchObject({ entryCount: 3, nutrients: final.totals.nutrients });
    expect(await app.listMealTemplates()).toEqual([saved]);
    await app.undo();
    expect(await app.listMealTemplates()).toEqual([saved]);
  });

  it('remaps manual portions after removal and keeps a chosen extra through another edit', async () => {
    const { app, ai } = await open();
    await connect(app);
    await capture(app);
    app.updateDraftItemQuantity(1, { amount: 165, unit: 'g' });
    ai.completeJson.mockResolvedValueOnce({ portions: [], remove: [0], additions: '' });
    const dal = await app.reviseActiveDraft('Skip the roti');
    expect(dal.manual_quantities).toEqual({ 0: { amount: 165, unit: 'g' } });
    const withFat = await app.answerDraftQuestion(dal.clarifying_questions[0]!.id, 'ghee');
    expect(withFat!.items).toHaveLength(2);
    expect(withFat!.items[0]!.quantity.amount).toBe(165);
    ai.completeJson.mockResolvedValueOnce({ portions: [{ index: 0, amount: 200, unit: 'g' }], remove: [], additions: '' });
    const revised = await app.reviseActiveDraft('Make the dal 200 g');
    expect(revised.items).toHaveLength(2);
    expect(revised.items[0]!.quantity.amount).toBe(200);
    expect(revised.items[1]).toEqual(withFat!.items[1]);
    expect(revised.clarifying_questions).toEqual([]);
    expect(revised.manual_quantities?.[0]).toBeUndefined();
  });

  it('keeps a reviewed draft on invalid edits, cancellation or concurrent changes', async () => {
    const { app, ai } = await open();
    await connect(app);
    await capture(app);
    const original = app.getActiveDraft();
    ai.completeJson.mockResolvedValueOnce({ portions: [], remove: [99], additions: '' });
    await expect(app.reviseActiveDraft('remove the salad')).rejects.toThrow();
    expect(app.getActiveDraft()).toBe(original);
    const abort = new AbortController();
    ai.completeJson.mockImplementationOnce(async () => {
      abort.abort();
      return { portions: [], remove: [0], additions: '' };
    });
    await expect(app.reviseActiveDraft('remove roti', abort.signal)).rejects.toThrow();
    expect(app.getActiveDraft()).toBe(original);
    ai.completeJson.mockImplementationOnce(async () => {
      app.updateDraftItemQuantity(1, { amount: 200, unit: 'g' });
      return { portions: [], remove: [0], additions: '' };
    });
    await expect(app.reviseActiveDraft('remove roti')).rejects.toThrow();
    expect(app.getActiveDraft()?.proposal.items[1]?.quantity.amount).toBe(200);
    app.discardActiveDraft();
    expect((await app.day(DATE)).totals.entryCount).toBe(0);
    expect(await app.listMealTemplates()).toEqual([]);
  });

  it('leaves an identical saved meal untouched on confirmation and Undo', async () => {
    const { app } = await open();
    await connect(app);
    await capture(app);
    const saved = await app.saveActiveDraftAsMeal('Whole wheat roti + Arhar dal');
    expect(await app.listMealTemplates()).toEqual([saved]);
    await app.confirmActiveDraft();
    expect(await app.listMealTemplates()).toEqual([saved]);
    await app.undo();
    expect(await app.listMealTemplates()).toEqual([saved]);
  });

  it('leaves a referenced saved meal template untouched when confirmed inside an AI draft', async () => {
    const { app, ai } = await open();
    await connect(app);
    await capture(app);
    const saved = await app.saveActiveDraftAsMeal('Weekday Dal Roti Combo');
    app.discardActiveDraft();
    const before = (await app.listMealTemplates()).find(template => template.id === saved.id)!;
    expect(before.use_count).toBe(0);
    expect(before.last_used_at).toBeNull();

    ai.completeJson.mockResolvedValueOnce({
      items: [{
        query: 'Weekday Dal Roti Combo',
        display_name: 'Weekday Dal Roti Combo',
        prep_state: 'prepared',
        amount: 1,
        unit: 'serving',
        portion_certainty: 'stated',
        estimated_fallback_per_100g: { kcal: 180, protein_g: 7, carbs_g: 28, fat_g: 4, fiber_g: 4 },
      }],
      clarifying_questions: [],
    });
    const draft = await app.captureMealWithAI({ text: 'Weekday Dal Roti Combo', meal: 'Dinner', date: DATE });
    expect(draft.items[0]?.food.id).toBe(`meal:${saved.id}`);

    await app.confirmActiveDraft();
    const afterConfirm = (await app.listMealTemplates()).find(template => template.id === saved.id)!;
    expect(afterConfirm.use_count).toBe(before.use_count);
    expect(afterConfirm.last_used_at).toBe(before.last_used_at);

    await app.undo();
    const afterUndo = (await app.listMealTemplates()).find(template => template.id === saved.id)!;
    expect(afterUndo.use_count).toBe(before.use_count);
    expect(afterUndo.last_used_at).toBe(before.last_used_at);
  });

  it('keeps draft photo state on the successful draft snapshot and isolates cancelled photo captures', async () => {
    const { app, ai } = await open();
    await connect(app);
    await capture(app);
    expect(app.getActiveDraft()?.imageDataUrl).toBeUndefined();

    // Cancelled photo capture for the same meal must not leak its photo onto the existing text draft.
    const abort = new AbortController();
    ai.completeJson.mockImplementationOnce(async () => {
      abort.abort();
      return extraction;
    });
    await expect(app.captureMealWithAI({
      text: '',
      imageDataUrl: 'data:image/jpeg;base64,Y2FuY2VsbGVk',
      meal: 'Lunch',
      date: DATE,
      signal: abort.signal,
    })).rejects.toThrow();
    expect(app.getActiveDraft()?.imageDataUrl).toBeUndefined();

    // Successful photo capture stores its imageDataUrl on the draft and preserves it through revisions.
    await app.captureMealWithAI({
      text: '2 rotis and dal',
      imageDataUrl: 'data:image/jpeg;base64,cmVhbG1lYWw=',
      meal: 'Lunch',
      date: DATE,
    });
    expect(app.getActiveDraft()?.imageDataUrl).toBe('data:image/jpeg;base64,cmVhbG1lYWw=');

    ai.completeJson.mockResolvedValueOnce({ portions: [{ index: 0, amount: 1, unit: 'roti' }], remove: [], additions: '' });
    await app.reviseActiveDraft('one roti, not two');
    expect(app.getActiveDraft()?.imageDataUrl).toBe('data:image/jpeg;base64,cmVhbG1lYWw=');
  });

  it('keeps same-name foods and saved meals with different nutrition or portions separate', async () => {
    const ai = {
      completeJson: vi.fn<AIProvider['completeJson']>().mockImplementation(async request => {
        if (request.instructions.startsWith('Choose one')) {
          const ambiguous = JSON.parse(request.userText) as { item_index: number }[];
          return { selections: ambiguous.map(item => ({ item_index: item.item_index, chosen_candidate_index: 0 })) };
        }
        return {
          items: [{
            query: 'zucchinifritterfixture',
            display_name: 'Zucchini fritter',
            prep_state: 'prepared',
            amount: 100,
            unit: 'g',
            portion_certainty: 'stated',
            estimated_fallback_per_100g: { kcal: 190, protein_g: 9, carbs_g: 22, fat_g: 7, fiber_g: null },
          }, extraction.items[0]],
          clarifying_questions: [],
        };
      }),
    };
    const { app } = await open({ aiProviderFactory: () => ai });
    await connect(app);
    const existingFood = foodRecordSchema.parse({
      id: generateId(), name: 'Zucchini fritter', prep_state: 'prepared', basis: 'per_serving', provenance_kind: 'user',
      nutrients: { kcal: 130, protein_g: 3, carbs_g: 12, fat_g: 8, fiber_g: null },
    });
    await app.saveCustomFood(existingFood);
    const proposal = await capture(app);
    const roti = proposal.items[1]!;
    const mealName = `${existingFood.name} + ${roti.food.name}`;
    const manualMeal = await app.saveMealTemplate({
      name: mealName, pinned: true, ingredients: [{ food: existingFood, quantity: { amount: 1, unit: 'serving' } },
        { food: roti.food, quantity: { ...roti.quantity, amount: roti.quantity.amount * 2 } }],
    });

    await app.confirmActiveDraft('same-name');
    expect(await app.listMealTemplates()).toEqual([manualMeal]);
    const estimate = (await app.deps.library.listCustomFoods()).find(food => food.id !== existingFood.id)!;
    expect(estimate).toMatchObject({ name: existingFood.name, basis: 'per_100g', provenance_kind: 'ai_estimate' });
    expect(calculateNutrition(estimate, { amount: 100, unit: 'g' }).kcal).toBe(190);
    expect((await app.search('rolled oats')).database.length).toBeGreaterThan(0);

    await app.undo();
    expect(await app.listMealTemplates()).toEqual([manualMeal]);
    expect(await app.deps.library.listCustomFoods()).toEqual([existingFood]);
  });

  it('lets AI redirect an active draft to an explicitly stated meal and lets the user override it before confirming', async () => {
    const ai = {
      completeJson: vi.fn<AIProvider['completeJson']>().mockResolvedValue({
        items: [extraction.items[0]],
        clarifying_questions: [],
        target_meal: 'Breakfast',
      }),
    };
    const { app } = await open({ aiProviderFactory: () => ai });
    await connect(app);

    const proposal = await app.captureMealWithAI({ text: 'I had 2 rotis for breakfast', meal: 'Dinner', date: DATE });
    expect(proposal.meal).toBe('Breakfast');
    expect(proposal.requested_meal).toBe('Dinner');
    expect(app.getActiveDraft()?.meal).toBe('Breakfast');
    expect(app.getActiveDraft()?.proposal.requested_meal).toBe('Dinner');

    const breakfastEntries = await app.confirmActiveDraft('ai-moved-meal');
    expect(breakfastEntries).toHaveLength(1);
    expect(breakfastEntries[0]!.meal).toBe('Breakfast');
    expect((await app.day(DATE)).day?.entries.map(entry => entry.meal)).toEqual(['Breakfast']);

    await app.captureMealWithAI({ text: 'I had 2 rotis for breakfast', meal: 'Dinner', date: DATE });
    app.setActiveDraftMeal('Lunch');
    expect(app.getActiveDraft()?.meal).toBe('Lunch');
    expect(app.getActiveDraft()?.proposal.meal).toBe('Lunch');
    expect(app.getActiveDraft()?.proposal.requested_meal).toBeUndefined();

    const lunchEntries = await app.confirmActiveDraft('user-overrode-meal');
    expect(lunchEntries[0]!.meal).toBe('Lunch');
  });
});
