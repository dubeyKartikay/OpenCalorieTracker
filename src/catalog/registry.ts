import { normalizeBarcode } from '../domain';
import type { FoodRecord, PackMeta } from '../domain';
import type { SqlDatabase } from '../storage/driver';
import { LibraryRepo } from '../storage/repos/libraryRepo';
import { PacksRepo } from '../storage/repos/packsRepo';
import { foodKey } from '../storage/repos/shared';
import { mergeFoodUnits, rankCandidates } from './ranker';
import { SqlitePackAdapter } from './sqlitePackAdapter';
import type { CatalogSearchResult, SearchCandidate, SearchOptions } from './types';
import { UserLibraryAdapter } from './userLibraryAdapter';

export interface MountedPack { packId: string; meta: PackMeta; priority: number; enabled: boolean }
export class FoodSourceRegistry {
  readonly userLibrary: UserLibraryAdapter;
  private readonly packs = new Map<string, { adapter: SqlitePackAdapter; meta: PackMeta; enabled: boolean }>();
  private readonly library: LibraryRepo;
  private readonly installed: PacksRepo;
  constructor(userDb: SqlDatabase) {
    this.userLibrary = new UserLibraryAdapter(userDb);
    this.library = new LibraryRepo(userDb);
    this.installed = new PacksRepo(userDb);
  }
  /** Takes ownership of a separately opened read-only handle after validation succeeds. */
  async mountPack(packId: string, db: SqlDatabase, priority = 100): Promise<void> {
    if (!Number.isFinite(priority)) throw new Error('Pack priority must be finite');
    if (this.packs.has(packId)) throw new Error(`Pack already mounted: ${packId}`);
    const adapter = await SqlitePackAdapter.create(db, priority);
    const meta = await adapter.getMeta();
    if (meta.pack_id !== packId) throw new Error('Pack id does not match its metadata');
    if (this.packs.has(packId)) {
      await adapter.close();
      throw new Error(`Pack already mounted: ${packId}`);
    }
    this.packs.set(packId, { adapter, meta, enabled: true });
  }
  /** Atomically swaps in a pre-validated adapter and closes any previous adapter for the same pack_id. */
  async commitPreparedPack(packId: string, adapter: SqlitePackAdapter, meta: PackMeta, enabled: boolean): Promise<void> {
    if (meta.pack_id !== packId) throw new Error('Pack id does not match its metadata');
    const previous = this.packs.get(packId);
    this.packs.set(packId, { adapter, meta, enabled });
    if (previous) {
      await previous.adapter.close().catch(() => {});
    }
  }
  async unmountPack(packId: string): Promise<void> {
    const pack = this.packs.get(packId);
    if (pack) {
      this.packs.delete(packId);
      await pack.adapter.close();
    }
  }
  async setPackEnabled(packId: string, enabled: boolean): Promise<void> {
    const pack = this.packs.get(packId);
    if (!pack) throw new Error(`Pack is not mounted: ${packId}`);
    await this.installed.setPackEnabled(packId, enabled);
    pack.enabled = enabled;
  }
  async setPackPriority(packId: string, priority: number): Promise<void> {
    if (!Number.isFinite(priority)) throw new Error('Pack priority must be finite');
    const pack = this.packs.get(packId);
    if (!pack) throw new Error(`Pack is not mounted: ${packId}`);
    await this.installed.setPackPriority(packId, priority);
    pack.adapter.priority = priority;
  }
  listMountedPacks(): MountedPack[] {
    return [...this.packs].map(([packId, pack]) => ({ packId, meta: { ...pack.meta }, enabled: pack.enabled, priority: pack.adapter.priority }))
      .sort((a, b) => a.priority - b.priority || a.packId.localeCompare(b.packId));
  }
  private async personalUnits(food: FoodRecord): Promise<FoodRecord> {
    return { ...food, units: mergeFoodUnits(food.units, await this.library.listUserFoodUnits(foodKey(food))) };
  }
  async search(query: string, options: SearchOptions = {}): Promise<CatalogSearchResult> {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Search limit must be a positive integer');
    const probeOptions: SearchOptions = { ...options, limit: limit + 1 };
    const enabledPacks = options.kind === 'meal'
      ? []
      : [...this.packs.values()].filter((pack) => pack.enabled).map((pack) => pack.adapter);
    const failedPackIds: string[] = [];
    const [userResults, ...packOutcomes] = await Promise.all([
      this.userLibrary.search(query, probeOptions),
      ...enabledPacks.map(async (source) => {
        try {
          return await source.search(query, probeOptions);
        } catch {
          failedPackIds.push(source.sourceId);
          return [] as SearchCandidate[];
        }
      }),
    ]);
    const results = [...userResults, ...packOutcomes.flat()];
    const databaseFoods = results.filter((candidate) => candidate.bucket === 'database').map((candidate) => candidate.food);
    const unitsByKey = await this.library.listUserFoodUnitsForKeys(databaseFoods.map((food) => foodKey(food)));
    const merged = results.map((candidate) => {
      if (candidate.bucket === 'yours') return candidate;
      const personal = unitsByKey.get(foodKey(candidate.food));
      if (!personal?.length) return candidate;
      return { ...candidate, food: { ...candidate.food, units: mergeFoodUnits(candidate.food.units, personal) } };
    });
    const ranked = rankCandidates(merged, query, options.preferredPrepState, {
      ...(options.energyUnit !== undefined ? { energyUnit: options.energyUnit } : {}),
      allowCalorieMatch: !options.exactMeals,
    });
    const dedupeBucket = (items: SearchCandidate[]) => {
      const seen = new Set<string>();
      const unique: SearchCandidate[] = [];
      for (const candidate of items) {
        const key = foodKey(candidate.food);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(candidate);
      }
      return unique;
    };
    const yoursAll = dedupeBucket(ranked.filter((candidate) => candidate.bucket === 'yours'));
    const databaseAll = dedupeBucket(ranked.filter((candidate) => candidate.bucket === 'database'));
    return {
      yours: yoursAll.slice(0, limit),
      database: databaseAll.slice(0, limit),
      hasMoreYours: yoursAll.length > limit,
      hasMoreDatabase: databaseAll.length > limit,
      ...(failedPackIds.length > 0 ? { failedPackIds } : {}),
    };
  }
  async lookupBarcode(rawCode: string, symbology?: string): Promise<FoodRecord | null> {
    const code = normalizeBarcode(rawCode, symbology);
    const custom = await this.userLibrary.lookupBarcode(code);
    if (custom) return custom;
    const packs = [...this.packs.values()].filter((pack) => pack.enabled).sort((a, b) => a.adapter.priority - b.adapter.priority || a.adapter.sourceId.localeCompare(b.adapter.sourceId));
    for (const pack of packs) {
      try {
        const food = await pack.adapter.lookupBarcode(code);
        if (food) return this.personalUnits(food);
      } catch { /* Isolate individual pack query failures so remaining sources still work. */ }
    }
    return null;
  }
  async getById(packId: string | null, foodId: string): Promise<FoodRecord | null> {
    if (packId === null || packId === this.userLibrary.sourceId) return this.userLibrary.getById(foodId);
    const pack = this.packs.get(packId);
    if (!pack?.enabled) return null;
    try {
      const food = await pack.adapter.getById(foodId);
      return food ? this.personalUnits(food) : null;
    } catch {
      return null;
    }
  }
  async close(): Promise<void> { for (const id of [...this.packs.keys()]) await this.unmountPack(id); }
}
