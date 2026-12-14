import { Asset } from 'expo-asset';
import * as Crypto from 'expo-crypto';
import { fetch as expoFetch } from 'expo/fetch';
import { AppState, Platform, Share } from 'react-native';
import { File, FileMode } from 'expo-file-system';
import * as FileSystem from 'expo-file-system/legacy';
import { openDatabaseAsync } from 'expo-sqlite';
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
import { createExpoSqliteDriver, DiaryRepo, GoalsRepo, HealthSyncRepo, LibraryRepo, migrateDatabase, PacksRepo, PhotoDraftRepo, WaterRepo } from '../storage';
import { createNativeHealthPort } from '../../modules/oct-health';
import { createNativeLoopbackAuthPort } from '../../modules/oct-oauth-loopback';
import { generateId } from '../domain';
import { initOffCache } from '../barcode';
import { createCredentialStore } from './credentials.native';
import { AppController } from './controller';
import type { AppRuntime } from './runtime';
import custom from '../../assets/packs/custom-home-pack.octpack.sqlite';
import { DEFAULT_BUNDLED_PACKS, DEPRECATED_STARTER_PACK_ID } from './bundledPacks';

export function waitForAndroidForeground(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      subscription.remove();
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(new Error('Sign-in cancelled while waiting for the app to return to the foreground'));
    };
    const becomeActive = () => {
      cleanup();
      resolve();
    };
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') becomeActive();
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else if (AppState.currentState === 'active') becomeActive();
  });
}

const bundledByPackId: Record<string, number> = {
  'custom-home-pack': custom,
};
async function openPack(uri: string) {
  if (!(await FileSystem.getInfoAsync(uri)).exists) throw new Error('Pack file is missing. Import it again.');
  const split = uri.lastIndexOf('/');
  const db = createExpoSqliteDriver(await openDatabaseAsync(uri.slice(split + 1), { useNewConnection: true }, uri.slice(0, split)));
  // Expo exposes no SQLITE_OPEN_READONLY flag. Enforce read-only SQL on each dedicated connection.
  try { await db.execAsync('PRAGMA query_only = ON'); return db; }
  catch (error) { await db.closeAsync(); throw error; }
}
export async function bootstrap(): Promise<AppRuntime> {
  if (!FileSystem.documentDirectory) throw new Error('The app document directory is unavailable.');
  const dir = `${FileSystem.documentDirectory}packs/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  // Sweep abandoned temp files from interrupted downloads.
  const existingPackFiles = await FileSystem.readDirectoryAsync(dir).catch(() => []);
  await Promise.all(
    existingPackFiles
      .filter(name => name.endsWith('.download.tmp'))
      .map(name => FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true }).catch(() => {})),
  );
  const userDb = createExpoSqliteDriver(await openDatabaseAsync('user-meals.db', { useNewConnection: true }));
  await userDb.execAsync('PRAGMA busy_timeout = 5000');
  const notices: string[] = [];
  let offCacheDb: ReturnType<typeof createExpoSqliteDriver> | null = null;
  let controller: AppController | null = null;
  try {
    await migrateDatabase(userDb);
    offCacheDb = createExpoSqliteDriver(await openDatabaseAsync('off_cache.sqlite', { useNewConnection: true }));
    await offCacheDb.execAsync('PRAGMA busy_timeout = 5000');
    await initOffCache(offCacheDb);
    const materializeBundledAsset = async (module: number, target: string) => {
      const asset = Asset.fromModule(module);
      if (asset.downloaded && asset.localUri) {
        const info = await FileSystem.getInfoAsync(asset.localUri);
        if (!info.exists) {
          asset.downloaded = false;
          asset.localUri = null;
        }
      }
      await asset.downloadAsync();
      const localUri = asset.localUri;
      if (!localUri) throw new Error('Bundled food pack could not be loaded');
      const isCached = !!FileSystem.cacheDirectory && localUri.startsWith(FileSystem.cacheDirectory);
      if (isCached) {
        try {
          await FileSystem.moveAsync({ from: localUri, to: target });
          asset.downloaded = false;
          asset.localUri = null;
          return;
        } catch {
          // Fall back to copying if moving across storage boundaries fails.
        }
      }
      await FileSystem.copyAsync({ from: localUri, to: target });
    };
    const toStoredPackPath = (fileName: string) => `packs/${fileName}`;
    const resolveManagedPackUri = (storedPath: string): { uri: string; storedPath: string; isManaged: boolean } => {
      if (storedPath.startsWith('packs/')) {
        return { uri: `${FileSystem.documentDirectory}${storedPath}`, storedPath, isManaged: true };
      }
      if (storedPath.startsWith(dir)) {
        const fileName = storedPath.slice(dir.length);
        return { uri: storedPath, storedPath: toStoredPackPath(fileName), isManaged: true };
      }
      // Recover managed pack filenames across iOS sandbox container UUID changes.
      const match = /\/packs\/([^/]+\.octpack\.sqlite)$/i.exec(storedPath);
      if (match) {
        const fileName = match[1]!;
        return { uri: `${dir}${fileName}`, storedPath: toStoredPackPath(fileName), isManaged: true };
      }
      return { uri: storedPath, storedPath, isManaged: false };
    };
    const resolveBundledPack = async (packId: string) => {
      const module = bundledByPackId[packId];
      if (module === undefined) return null;
      const fileName = `${generateId()}.octpack.sqlite`;
      const target = `${dir}${fileName}`;
      await materializeBundledAsset(module, target);
      try {
        const db = await openPack(target);
        return { db, filePath: toStoredPackPath(fileName) };
      } catch (error) {
        await FileSystem.deleteAsync(target, { idempotent: true });
        throw error;
      }
    };
    const deleteManagedPackFile = async (filePath: string, replacedByPath?: string) => {
      const resolved = resolveManagedPackUri(filePath);
      if (!resolved.isManaged) return;
      if (replacedByPath && resolveManagedPackUri(replacedByPath).uri === resolved.uri) {
        return;
      }
      await FileSystem.deleteAsync(resolved.uri, { idempotent: true }).catch(() => {});
    };
    const packs = new PacksRepo(userDb);
    const app = new AppController({ userDb, offCacheDb, credentials: createCredentialStore(), catalog: new FoodSourceRegistry(userDb),
      diary: new DiaryRepo(userDb), library: new LibraryRepo(userDb), goals: new GoalsRepo(userDb), packs,
      water: new WaterRepo(userDb), healthSync: new HealthSyncRepo(userDb), photoDrafts: new PhotoDraftRepo(userDb),
      healthPort: createNativeHealthPort(Platform.OS),
      loopbackAuth: createNativeLoopbackAuthPort(),
      ...(Platform.OS === 'android' ? { waitForOAuthForeground: waitForAndroidForeground } : {}),
      pkceCrypto: {
        getRandomBytes: count => Crypto.getRandomBytesAsync(count),
        sha256: async data => new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, data as BufferSource)),
      },
      aiFetch: expoFetch as unknown as typeof globalThis.fetch,
      resolveBundledPack,
      onDeletePackFile: deleteManagedPackFile });
    controller = app;
    const importPackFromFile = async (uri: string, priority = 50) => {
      const fileName = `${generateId()}.octpack.sqlite`;
      const target = `${dir}${fileName}`;
      await FileSystem.copyAsync({ from: uri, to: target });
      try { await app.installPack(await openPack(target), toStoredPackPath(fileName), priority); }
      catch (error) { await FileSystem.deleteAsync(target, { idempotent: true }); throw error; }
    };
    const installAsset = async (module: number, priority: number) => {
      const fileName = `${generateId()}.octpack.sqlite`;
      const target = `${dir}${fileName}`;
      await materializeBundledAsset(module, target);
      try { await app.installPack(await openPack(target), toStoredPackPath(fileName), priority); }
      catch (error) { await FileSystem.deleteAsync(target, { idempotent: true }); throw error; }
    };
    const installed = await packs.listInstalledPacks();
    const mountedPackIds = new Set<string>();
    for (const pack of installed) {
      if (pack.pack_id === DEPRECATED_STARTER_PACK_ID) {
        await packs.removePack(pack.pack_id);
        if (pack.file_path) await deleteManagedPackFile(pack.file_path);
        continue;
      }
      if (!pack.file_path) {
        const bundledPack = await resolveBundledPack(pack.pack_id).catch(() => null);
        if (!bundledPack) continue;
        try {
          await app.installPack(bundledPack.db, bundledPack.filePath, pack.priority);
          await app.setPackEnabled(pack.pack_id, pack.enabled);
          mountedPackIds.add(pack.pack_id);
        } catch (error) {
          await deleteManagedPackFile(bundledPack.filePath);
          notices.push(`${pack.meta.name}: ${error instanceof Error ? error.message : 'Could not open pack'}`);
        }
        continue;
      }
      try {
        const resolved = resolveManagedPackUri(pack.file_path);
        await app.installPack(await openPack(resolved.uri), resolved.storedPath, pack.priority);
        await app.setPackEnabled(pack.pack_id, pack.enabled);
        mountedPackIds.add(pack.pack_id);
      } catch (error) {
        const bundledPack = await resolveBundledPack(pack.pack_id).catch(() => null);
        if (bundledPack) {
          try {
            await app.installPack(bundledPack.db, bundledPack.filePath, pack.priority);
            await app.setPackEnabled(pack.pack_id, pack.enabled);
            mountedPackIds.add(pack.pack_id);
            continue;
          } catch (recoveryError) {
            await deleteManagedPackFile(bundledPack.filePath);
            notices.push(`${pack.meta.name}: ${recoveryError instanceof Error ? recoveryError.message : 'Could not open pack'}`);
            continue;
          }
        }
        notices.push(`${pack.meta.name}: ${error instanceof Error ? error.message : 'Could not open pack'}`);
      }
    }
    const prefs = await app.getPreferences();
    const dismissed = new Set(prefs.dismissedBundledPackIds);
    for (const def of DEFAULT_BUNDLED_PACKS) {
      if (!mountedPackIds.has(def.packId) && !dismissed.has(def.packId)) {
        const module = bundledByPackId[def.packId];
        if (module !== undefined) await installAsset(module, def.priority);
      }
    }
    const envCatalogUrl = typeof process !== 'undefined' ? process.env.EXPO_PUBLIC_PACK_CATALOG_URL?.trim() : undefined;
    const defaultCatalogUrl = envCatalogUrl || DEFAULT_PACK_CATALOG_URL;
    const uninstallPack = async (packId: string) => {
      await app.uninstallPack(packId);
    };
    const remotePacks: RemotePackManager = {
      defaultCatalogUrl,
      fetchCatalog: (catalogUrl, signal) =>
        fetchRemotePackCatalog(catalogUrl ?? defaultCatalogUrl, {
          fetchImpl: expoFetch as unknown as typeof globalThis.fetch,
          signal,
        }),
      downloadAndInstallPack: (entry, catalogUrl, options) => {
        const expectedResetGeneration = app.getDataResetGeneration();
        return downloadVerifyAndInstallPack(
          entry,
          catalogUrl,
          {
            downloadToTemp: async (url, dlOptions) => {
              const tempUri = `${dir}${generateId()}.download.tmp`;
              const cleanup = async () => {
                await FileSystem.deleteAsync(tempUri, { idempotent: true }).catch(() => {});
              };
              try {
                // Stream via expo/fetch (`redirect: 'manual'`) rather than File.createDownloadTask:
                // expo-file-system's native DownloadTask uses OkHttp/URLSession with automatic
                // redirect following (including HTTPS->HTTP) and no redirect interception hook.
                const response = await fetchHttpsPackResource(url, {
                  fetchImpl: expoFetch as unknown as typeof globalThis.fetch,
                  signal: dlOptions.signal,
                });
                if (!response.ok) {
                  void response.body?.cancel?.().catch(() => {});
                  throw new Error(`Food pack could not be loaded (HTTP ${response.status})`);
                }
                const tempFile = new File(tempUri);
                tempFile.create({ overwrite: true, intermediates: true });
                const fileHandle = tempFile.open(FileMode.WriteOnly);
                let bytesWritten = 0;
                try {
                  const streamed = await streamPackResponseBody(
                    response,
                    chunk => fileHandle.writeBytes(chunk),
                    {
                      signal: dlOptions.signal,
                      onProgress: dlOptions.onProgress,
                      coalesceBytes: 256 * 1024,
                    },
                  );
                  bytesWritten = streamed.bytesWritten;
                } finally {
                  fileHandle.close();
                }
                const sha256 = await tempFile.digest('SHA-256');
                return {
                  localPath: tempFile.uri,
                  sizeBytes: typeof tempFile.size === 'number' ? tempFile.size : bytesWritten,
                  sha256,
                  cleanup,
                };
              } catch (error) {
                await cleanup();
                throw error;
              }
            },
            commitVerifiedPack: async (handle, remoteEntry, commitOptions) => {
              const fileName = `${generateId()}.octpack.sqlite`;
              const target = `${dir}${fileName}`;
              await FileSystem.moveAsync({ from: handle.localPath, to: target });
              let db: ReturnType<typeof createExpoSqliteDriver> | null = null;
              let handedToController = false;
              try {
                db = await openPack(target);
                const verifiedMeta = await validatePackDatabase(db);
                if (verifiedMeta.pack_id !== remoteEntry.pack_id) {
                  throw new Error(`Pack ID mismatch: catalog declared ${remoteEntry.pack_id} but file contains ${verifiedMeta.pack_id}`);
                }
                handedToController = true;
                return await app.installPack(db, toStoredPackPath(fileName), commitOptions.priority, {
                  preserveExistingSettings: true,
                  expectedResetGeneration,
                });
              } catch (error) {
                if (!handedToController) {
                  await db?.closeAsync().catch(() => {});
                }
                await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
                throw error;
              }
            },
          },
          options,
        );
      },
      uninstallPack,
    };
    return { controller: app, remotePacks, notices, importPackFromFile, uninstallPack,
      importSampleCustomPack: () => installAsset(custom, 50),
      readTextFile: uri => FileSystem.readAsStringAsync(uri),
      saveBackup: async (contents, filename = 'open-calorie-tracker-backup-v2.json') => {
        const path = `${FileSystem.documentDirectory}${filename}`;
        await FileSystem.writeAsStringAsync(path, contents); return path;
      },
      shareBackup: async (contents, filename, savedPath) => {
        if (Platform.OS === 'android' && FileSystem.StorageAccessFramework?.requestDirectoryPermissionsAsync) {
          const perms = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
          if (!perms.granted) return null;
          const mimeType = filename.toLowerCase().endsWith('.csv') ? 'text/csv' : 'application/json';
          const fileUri = await FileSystem.StorageAccessFramework.createFileAsync(perms.directoryUri, filename, mimeType);
          await FileSystem.writeAsStringAsync(fileUri, contents);
          return fileUri;
        }
        const shared = await Share.share({
          title: filename,
          message: Platform.OS === 'ios' ? filename : contents,
          ...(Platform.OS === 'ios' && savedPath ? { url: savedPath } : {}),
        });
        if (shared.action === Share.dismissedAction) return null;
        return savedPath ?? filename;
      },
      clearSandboxExports: async () => {
        if (FileSystem.documentDirectory) {
          const entries = await FileSystem.readDirectoryAsync(FileSystem.documentDirectory).catch(() => []);
          const exportFiles = entries.filter(name => /^open-calorie-tracker-.*\.(?:json|csv)$/i.test(name));
          await Promise.all(
            exportFiles.map(name => FileSystem.deleteAsync(`${FileSystem.documentDirectory}${name}`, { idempotent: true })),
          );
        }
        if (FileSystem.cacheDirectory) {
          const cached = await FileSystem.readDirectoryAsync(FileSystem.cacheDirectory).catch(() => []);
          const tempPhotos = cached.filter(name => /^(?:oct[-_]|capture[-_]|meal[-_]).*\.(?:jpe?g|png|webp)$/i.test(name));
          await Promise.all(
            tempPhotos.map(name => FileSystem.deleteAsync(`${FileSystem.cacheDirectory}${name}`, { idempotent: true })),
          );
        }
      } };
  } catch (error) {
    if (controller) await controller.close(); else { await offCacheDb?.closeAsync(); await userDb.closeAsync(); }
    throw error;
  }
}
