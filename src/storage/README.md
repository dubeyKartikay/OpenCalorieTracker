# Wave 2A integration

Use `src/storage` and `src/catalog` for native runtime imports. The Node 24 test driver lives at `src/storage/nodeDriver` and is deliberately absent from the storage barrel so Metro never traverses `node:sqlite`. Expo's driver imports `SQLiteDatabase` as a type only.

## Open and initialize

```ts
import { openDatabaseAsync } from 'expo-sqlite';
import { createExpoSqliteDriver, migrateDatabase, DiaryRepo, LibraryRepo } from '@/storage';
import { FoodSourceRegistry } from '@/catalog';

const userDb = createExpoSqliteDriver(await openDatabaseAsync('user-meals.db'));
await migrateDatabase(userDb);
const diary = new DiaryRepo(userDb);
const library = new LibraryRepo(userDb);
const catalog = new FoodSourceRegistry(userDb);
```

Each repository also has a `create…Repo(db)` factory. Dates use `YYYY-MM-DD`; timestamps must include a UTC offset. A missing diary day returns `null`; a stored empty day has `entries: []` and its explicit completeness. Draft entries are included in day reads; domain `sumNutrients` excludes drafts.

## Transactions, confirmation and Undo

`db.withTransactionAsync(async tx => { … })` provides a scoped handle. Use `tx` for every repository/query inside the callback. Calling the outer database from inside its transaction waits on itself. Scoped transactions can nest via savepoints. The driver serializes ordinary operations as well as transactions so outside writes cannot be rolled back by unrelated work.

`diary.confirmEntry(snapshotOrDraftId)` freezes the supplied snapshot, learns the portion once, and returns the original confirmed row on an idempotency-key retry. Keep an operation's idempotency key stable across retries. `deleteEntry(id)` returns the complete snapshot (or `null`); feed that snapshot to `restoreEntry` for Undo. Restoration does not increment learned frequency. Explicit `updateEntry`/`moveEntry` edit the stored snapshot; catalog/recipe edits and pack removal never do.

## Packs and search

Import/copy a pack file with the platform filesystem, open a **separate read-only** handle, then call `catalog.mountPack(packId, handle, priority)`. No `ATTACH` is used. Register its persistent path/metadata separately with `PacksRepo.registerPack`; on startup read `listInstalledPacks`, open each available file read-only, mount it, then apply its stored enabled state. `mountPack` validates without modifying the pack. Ownership of its handle transfers to the registry after a successful mount; close failed mount handles yourself. `unmountPack` and `catalog.close()` close owned pack handles, leaving `userDb` open.

Search returns `{ yours, database }`, each ordered by semantic tier, preparation, priority and within-source rank. `limit` is a per-source candidate bound and per-output-bucket bound (default 50). FTS/BM25 scores never cross pack boundaries. Barcode lookup returns a food or `null`; invalid/ambiguous input throws the domain `BarcodeError`. Eight digits require an explicit symbology.

Personal unit keys are the packed food key or the personal record ID. Use the exported foodKey helper to compute them. Meals use MealTemplate with frozen ingredients and a meal-prefixed catalog ID. The nutrition basis is one serving, calculated as the total divided by the configured serving count or one by default. Cooked weight enables conversion to grams.

Call catalog.userLibrary.getNutritionForQuantity for meals and copy unknownCount into the diary snapshot. RecipeBatch records capture the ingredients and yield for one cook. Use calculateBatchServing for those snapshots.
## Export and restore

Version 2 backups include meal templates, cooked batches, diary snapshots, water logs, custom foods and barcode links, personal units and learned portions, goals, weigh-ins, and pack metadata.

restoreBundle validates before writing and runs in one transaction. Merge retains matching local records. Replace restores the backup after clearing the corresponding user tables. Pack metadata is restored disabled until the pack file is imported.
## Verification

Storage/catalog tests use real Node SQLite, including FTS5, in-memory databases, actual temporary `.octpack.sqlite` files, read-only opens, close/reopen persistence, failure-trigger rollback, and the full search → portion → confirm → restart → export/restore path.
