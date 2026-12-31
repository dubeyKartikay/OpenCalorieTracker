import type { AppRuntime } from './runtime';
import { Asset } from 'expo-asset';
import {
  DEFAULT_PACK_CATALOG_URL,
  downloadVerifyAndInstallPack,
  fetchHttpsPackResource,
  fetchRemotePackCatalog,
  FoodSourceRegistry,
  streamPackResponseBody,
  validatePackDatabase,
  type RemotePackManager,
} from '../catalog';
import { DiaryRepo, GoalsRepo, HealthSyncRepo, LibraryRepo, migrateDatabase, PacksRepo, PhotoDraftRepo, WaterRepo } from '../storage';
import { createUnavailableHealthPort } from '../health';
import { initOffCache } from '../barcode';
import { generateId } from '../domain';
import { AppController } from './controller';
import { createCredentialStore } from './credentials';
import { createWebSqliteDriver, deleteWebDatabase, readWebDatabase, writeWebDatabase } from './webSqliteDriver';
import custom from '../../assets/packs/custom-home-pack.octpack.sqlite';
import { DEFAULT_BUNDLED_PACKS, DEPRECATED_STARTER_PACK_ID } from './bundledPacks';

const bundledWebByPackId: Record<string, { module: number; filePath: string }> = {
  'custom-home-pack': { module: custom, filePath: 'bundled:custom' },
};
const bundledWebByPath = new Map(Object.values(bundledWebByPackId).map(entry => [entry.filePath, entry]));

async function fetchRemoteHttpsBytes(
  url: string,
  signal?: AbortSignal,
  onProgress?: (bytesWritten: number, totalBytes: number) => void,
) {
  const response = await fetchHttpsPackResource(url, { signal });
  if (!response.ok) {
    void response.body?.cancel?.().catch(() => {});
    throw new Error(`Food pack could not be loaded (HTTP ${response.status})`);
  }
  const chunks: Uint8Array[] = [];
  const { bytesWritten } = await streamPackResponseBody(
    response,
    chunk => { chunks.push(chunk); },
    { signal, onProgress },
  );
  if (chunks.length === 1) return chunks[0]!;
  const result = new Uint8Array(bytesWritten);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function fetchBytes(uri: string, signal?: AbortSignal, onProgress?: (bytesWritten: number, totalBytes: number) => void) {
  const response = await fetch(uri, signal ? { signal } : undefined);
  if (!response.ok) throw new Error(`Food pack could not be loaded (HTTP ${response.status})`);
  const totalBytes = Number(response.headers.get('content-length') ?? -1);
  if (!response.body || !onProgress) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    onProgress?.(bytes.byteLength, totalBytes > 0 ? totalBytes : bytes.byteLength);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesWritten = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      bytesWritten += value.byteLength;
      onProgress(bytesWritten, totalBytes);
    }
  }
  const result = new Uint8Array(bytesWritten);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
/** Metro selects bootstrap.native on devices; browsers use SQLite WASM with FTS5. */
export async function bootstrap(): Promise<AppRuntime> {
  const userDb = await createWebSqliteDriver({ name: 'user-meals.db' });
  let offCacheDb: Awaited<ReturnType<typeof createWebSqliteDriver>> | null = null;
  let app: AppController | null = null;
  try {
    await migrateDatabase(userDb);
    offCacheDb = await createWebSqliteDriver({ name: 'off_cache.sqlite' }); await initOffCache(offCacheDb);
    const packs = new PacksRepo(userDb);
    const resolveBundledPack = async (packId: string) => {
      const entry = bundledWebByPackId[packId];
      if (!entry) return null;
      const asset = await Asset.fromModule(entry.module).downloadAsync();
      const db = await createWebSqliteDriver({ bytes: await fetchBytes(asset.localUri ?? asset.uri), readOnly: true });
      return { db, filePath: entry.filePath };
    };
    const deleteManagedWebPack = async (filePath: string) => {
      if (filePath.startsWith('pack:')) {
        await deleteWebDatabase(filePath).catch(() => {});
      }
    };
    const envAiManifestUrl = typeof process !== 'undefined' ? process.env.EXPO_PUBLIC_AI_MODEL_MANIFEST_URL?.trim() : undefined;
    app = new AppController({ userDb, offCacheDb, credentials: createCredentialStore(), catalog: new FoodSourceRegistry(userDb),
      diary: new DiaryRepo(userDb), library: new LibraryRepo(userDb), goals: new GoalsRepo(userDb), packs,
      water: new WaterRepo(userDb), healthSync: new HealthSyncRepo(userDb), photoDrafts: new PhotoDraftRepo(userDb),
      healthPort: createUnavailableHealthPort('web'),
      aiModelManifestFetch: globalThis.fetch,
      ...(envAiManifestUrl ? { aiModelManifestUrl: envAiManifestUrl } : {}),
      resolveBundledPack, onDeletePackFile: deleteManagedWebPack });
    const controller = app;
    const notices: string[] = [];
    const installBytes = async (bytes: Uint8Array, path: string, priority: number) => {
      const handle = await createWebSqliteDriver({ bytes, readOnly: true });
      await controller.installPack(handle, path, priority);
    };
    const importPackFromFile = async (uri: string) => {
      const bytes = await fetchBytes(uri); const path = `pack:${generateId()}`;
      // Store the immutable source too: a selected blob URL will not survive reload.
      await writeWebDatabase(path, bytes); await installBytes(bytes, path, 50);
    };
    const installAsset = async (module: number, path: string, priority: number) => {
      const asset = await Asset.fromModule(module).downloadAsync();
      await installBytes(await fetchBytes(asset.localUri ?? asset.uri), path, priority);
    };
    const installed = await packs.listInstalledPacks();
    const mountedPackIds = new Set<string>();
    for (const pack of installed) {
      if (pack.pack_id === DEPRECATED_STARTER_PACK_ID) {
        await packs.removePack(pack.pack_id);
        continue;
      }
      try {
        const bundledEntry = (pack.file_path ? bundledWebByPath.get(pack.file_path) : undefined)
          ?? (!pack.file_path ? bundledWebByPackId[pack.pack_id] : undefined);
        if (bundledEntry) {
          await installAsset(bundledEntry.module, bundledEntry.filePath, pack.priority);
        } else {
          const bytes = pack.file_path ? await readWebDatabase(pack.file_path) : null;
          if (!bytes) throw new Error('Pack file is missing. Import it again.');
          await installBytes(bytes, pack.file_path!, pack.priority);
        }
        await controller.setPackEnabled(pack.pack_id, pack.enabled);
        mountedPackIds.add(pack.pack_id);
      } catch (error) { notices.push(`${pack.meta.name}: ${error instanceof Error ? error.message : 'Could not open pack'}`); }
    }
    const prefs = await controller.getPreferences();
    const dismissed = new Set(prefs.dismissedBundledPackIds);
    for (const def of DEFAULT_BUNDLED_PACKS) {
      if (!mountedPackIds.has(def.packId) && !dismissed.has(def.packId)) {
        const entry = bundledWebByPackId[def.packId];
        if (entry) await installAsset(entry.module, entry.filePath, def.priority);
      }
    }
    const envCatalogUrl = typeof process !== 'undefined' ? process.env.EXPO_PUBLIC_PACK_CATALOG_URL?.trim() : undefined;
    const defaultCatalogUrl = envCatalogUrl || DEFAULT_PACK_CATALOG_URL;
    const pendingWebBytes = new Map<string, Uint8Array>();
    const uninstallPack = async (packId: string) => {
      await controller.uninstallPack(packId);
    };
    const remotePacks: RemotePackManager = {
      defaultCatalogUrl,
      fetchCatalog: (catalogUrl, signal) => fetchRemotePackCatalog(catalogUrl ?? defaultCatalogUrl, { signal }),
      downloadAndInstallPack: (entry, catalogUrl, options) => {
        const expectedResetGeneration = controller.getDataResetGeneration();
        return downloadVerifyAndInstallPack(
          entry,
          catalogUrl,
          {
            downloadToTemp: async (url, dlOptions) => {
              const bytes = await fetchRemoteHttpsBytes(url, dlOptions.signal, dlOptions.onProgress);
              const token = `tmp:${generateId()}`;
              pendingWebBytes.set(token, bytes);
              return {
                localPath: token,
                sizeBytes: bytes.byteLength,
                sha256: await sha256Hex(bytes),
                cleanup: async () => { pendingWebBytes.delete(token); },
              };
            },
            commitVerifiedPack: async (handle, remoteEntry, commitOptions) => {
              const bytes = pendingWebBytes.get(handle.localPath);
              pendingWebBytes.delete(handle.localPath);
              if (!bytes) throw new Error('Downloaded pack bytes were lost before installation');
              const db = await createWebSqliteDriver({ bytes, readOnly: true });
              let handedToController = false;
              let storedPath: string | null = null;
              try {
                const verifiedMeta = await validatePackDatabase(db);
                if (verifiedMeta.pack_id !== remoteEntry.pack_id) {
                  throw new Error(`Pack ID mismatch: catalog declared ${remoteEntry.pack_id} but file contains ${verifiedMeta.pack_id}`);
                }
                storedPath = `pack:${generateId()}`;
                await writeWebDatabase(storedPath, bytes);
                handedToController = true;
                return await controller.installPack(db, storedPath, commitOptions.priority, {
                  preserveExistingSettings: true,
                  expectedResetGeneration,
                });
              } catch (error) {
                if (!handedToController) {
                  await db.closeAsync().catch(() => {});
                }
                if (storedPath) {
                  await deleteWebDatabase(storedPath).catch(() => {});
                }
                throw error;
              }
            },
          },
          options,
        );
      },
      uninstallPack,
    };
    return { controller, remotePacks, notices, importPackFromFile, uninstallPack,
      importSampleCustomPack: () => installAsset(custom, 'bundled:custom', 50),
      readTextFile: async uri => { const response = await fetch(uri); if (!response.ok) throw new Error('Backup could not be read'); return response.text(); },
      saveBackup: async (contents, filename = 'open-calorie-tracker-backup-v2.json') => {
        const url = URL.createObjectURL(new Blob([contents], { type: filename.toLowerCase().endsWith('.csv') ? 'text/csv;charset=utf-8' : 'application/json' }));
        try { const link = document.createElement('a'); link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove(); }
        finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
        return filename;
      } };
  } catch (error) {
    if (app) await app.close(); else { await offCacheDb?.closeAsync(); await userDb.closeAsync(); }
    throw error;
  }
}
