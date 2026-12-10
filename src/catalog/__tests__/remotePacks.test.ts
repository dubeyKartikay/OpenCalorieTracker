import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AppController } from '../../app/controller';
import { DiaryRepo, GoalsRepo, HealthSyncRepo, LibraryRepo, migrateDatabase, PacksRepo, PhotoDraftRepo, WaterRepo } from '../../storage';
import { createNodeSqliteDriver } from '../../storage/nodeDriver';
import {
  classifyRemotePackStatus,
  downloadVerifyAndInstallPack,
  fetchRemotePackCatalog,
  filterRemotePacks,
  FoodSourceRegistry,
  formatByteSize,
  normalizeCatalogUrl,
  parseRemotePackCatalog,
  resolvePackDownloadUrls,
  validatePackDatabase,
  type PackDownloadProgress,
  type RemotePackEntry,
} from '../index';

const FIXTURE_CUSTOM = resolve('assets/packs/custom-home-pack.octpack.sqlite');
const FIXTURE_USDA = resolve('assets/packs/usda-fdc-starter.octpack.sqlite');

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-remote-packs-'));
  tempDirs.push(dir);
  return dir;
};

async function sha256(bytes: Uint8Array): Promise<string> {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('remote food pack pipeline', () => {
  afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('normalizes catalog URLs and resolves relative + mirror URLs cleanly across hosts', () => {
    expect(normalizeCatalogUrl('  https://example.com/packs/packs-catalog.v1.json  '))
      .toBe('https://example.com/packs/packs-catalog.v1.json');
    expect(() => normalizeCatalogUrl('file:///etc/passwd')).toThrow(/protocol/i);
    expect(() => normalizeCatalogUrl('not a url')).toThrow(/valid/i);

    const ghCatalog = 'https://github.com/dubeyKartikay/OpenCalorieTracker/releases/latest/download/packs-catalog.v1.json';
    const r2Catalog = 'https://packs.example.com/v1/packs-catalog.v1.json';

    expect(resolvePackDownloadUrls({ urls: ['india-curated.octpack.sqlite', 'https://mirror.example.org/india.sqlite'] }, ghCatalog)).toEqual([
      'https://github.com/dubeyKartikay/OpenCalorieTracker/releases/latest/download/india-curated.octpack.sqlite',
      'https://mirror.example.org/india.sqlite',
    ]);
    expect(resolvePackDownloadUrls({ urls: ['india-curated.octpack.sqlite'] }, r2Catalog)).toEqual([
      'https://packs.example.com/v1/india-curated.octpack.sqlite',
    ]);
    expect(() => resolvePackDownloadUrls({ urls: ['file:///tmp/evil.sqlite'] }, r2Catalog)).toThrow(/protocol/i);
  });

  it('classifies install statuses and filters remote catalogs accurately', () => {
    const entries: RemotePackEntry[] = [
      {
        pack_id: 'india-curated',
        name: 'Indian Dishes',
        description: 'Curated Indian dishes',
        version: '2026.2',
        kind: 'regional',
        region: 'IN',
        food_count: 30030,
        schema_version: 1,
        license: 'CC',
        attribution_text: 'IFCT',
        attribution_url: null,
        size_bytes: 18_000_000,
        sha256: 'a'.repeat(64),
        urls: ['india-curated.octpack.sqlite'],
        tags: ['india', 'regional'],
        recommended: true,
        default_priority: 100,
        built_at: null,
      },
      {
        pack_id: 'indian-restaurants',
        name: 'Indian restaurants',
        description: 'Chain menus',
        version: '2026.1',
        kind: 'branded',
        region: 'IN',
        food_count: 3994,
        schema_version: 1,
        license: 'NOASSERTION',
        attribution_text: 'Menus',
        attribution_url: null,
        size_bytes: 1_855_488,
        sha256: 'b'.repeat(64),
        urls: ['indian-restaurants.octpack.sqlite'],
        tags: ['india', 'restaurants'],
        recommended: true,
        default_priority: 200,
        built_at: null,
      },
      {
        pack_id: 'world-italian',
        name: 'Italian Dishes',
        description: 'Standalone Italian cuisine',
        version: '2026.3',
        kind: 'regional',
        region: 'IT',
        food_count: 14952,
        schema_version: 1,
        license: 'CC',
        attribution_text: 'RecipeDB',
        attribution_url: null,
        size_bytes: 6_856_704,
        sha256: 'c'.repeat(64),
        urls: ['world-italian.octpack.sqlite'],
        tags: ['world', 'italian'],
        recommended: false,
        default_priority: 350,
        built_at: null,
      },
    ];

    const installed = [
      {
        pack_id: 'india-curated',
        mounted: true,
        meta: {
          pack_id: 'india-curated', name: 'Indian Dishes', version: '2026.1', kind: 'regional', region: 'IN',
          license: 'CC', attribution_text: 'IFCT', attribution_url: null, schema_version: 1,
        },
      },
      {
        pack_id: 'indian-restaurants',
        mounted: true,
        meta: {
          pack_id: 'indian-restaurants', name: 'Indian restaurants', version: '2026.1', kind: 'branded', region: 'IN',
          license: 'NOASSERTION', attribution_text: 'Menus', attribution_url: null, schema_version: 1,
        },
      },
      {
        pack_id: 'world-italian',
        mounted: false,
        meta: {
          pack_id: 'world-italian', name: 'Italian Dishes', version: '2026.3', kind: 'regional', region: 'IT',
          license: 'CC', attribution_text: 'RecipeDB', attribution_url: null, schema_version: 1,
        },
      },
    ];

    expect(classifyRemotePackStatus(entries[0]!, installed)).toBe('update_available');
    expect(classifyRemotePackStatus(entries[1]!, installed)).toBe('installed');
    expect(classifyRemotePackStatus(entries[2]!, installed)).toBe('missing_file');
    expect(classifyRemotePackStatus(entries[2]!, [])).toBe('not_installed');

    expect(filterRemotePacks(entries, { filter: 'recommended' }).map(p => p.pack_id)).toEqual(['india-curated', 'indian-restaurants']);
    expect(filterRemotePacks(entries, { filter: 'restaurants' }).map(p => p.pack_id)).toEqual(['indian-restaurants']);
    expect(filterRemotePacks(entries, { filter: 'recommended', query: 'italian' }).map(p => p.pack_id)).toEqual(['world-italian']);
    expect(formatByteSize(1_855_488)).toBe('1.8 MB');
  });

  it('falls back across mirrors, rejects SHA-256 corruption, and cleans up temp files', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const digest = await sha256(payload);
    const entry: RemotePackEntry = {
      pack_id: 'test-pack',
      name: 'Test Pack',
      description: null,
      version: '1.0.0',
      kind: 'custom',
      region: null,
      food_count: 10,
      schema_version: 2,
      license: 'CC0-1.0',
      attribution_text: 'Test',
      attribution_url: null,
      size_bytes: payload.byteLength,
      sha256: digest,
      urls: ['https://primary.example/pack.sqlite', 'https://mirror.example/pack.sqlite'],
      tags: [],
      recommended: true,
      default_priority: 150,
      built_at: null,
    };

    const triedUrls: string[] = [];
    const phases: PackDownloadProgress['phase'][] = [];
    let cleaned = 0;

    const meta = await downloadVerifyAndInstallPack(
      entry,
      'https://primary.example/packs-catalog.v1.json',
      {
        downloadToTemp: async (url, options) => {
          triedUrls.push(url);
          if (url.startsWith('https://primary.example')) {
            throw new Error('Software caused connection abort (ECONNABORTED)');
          }
          options.onProgress?.(4, 8);
          options.onProgress?.(8, 8);
          return {
            localPath: '/tmp/ok.tmp',
            sizeBytes: payload.byteLength,
            sha256: digest,
            cleanup: async () => { cleaned++; },
          };
        },
        commitVerifiedPack: async (_handle, remoteEntry) => ({
          pack_id: remoteEntry.pack_id,
          name: remoteEntry.name,
          version: remoteEntry.version,
          kind: remoteEntry.kind,
          region: remoteEntry.region,
          license: remoteEntry.license,
          attribution_text: remoteEntry.attribution_text,
          attribution_url: remoteEntry.attribution_url,
          schema_version: 2,
        }),
      },
      { onProgress: p => phases.push(p.phase) },
    );

    expect(meta.pack_id).toBe('test-pack');
    expect(triedUrls).toEqual(['https://primary.example/pack.sqlite', 'https://mirror.example/pack.sqlite']);
    expect(phases).toContain('downloading');
    expect(phases).toContain('verifying');
    expect(phases).toContain('installing');
    expect(cleaned).toBe(0);

    // Corrupted digest must clean up temp file and never call commitVerifiedPack.
    let commitCalled = false;
    await expect(
      downloadVerifyAndInstallPack(
        { ...entry, urls: ['https://primary.example/corrupt.sqlite'] },
        'https://primary.example/packs-catalog.v1.json',
        {
          downloadToTemp: async () => ({
            localPath: '/tmp/bad.tmp',
            sizeBytes: payload.byteLength,
            sha256: '0'.repeat(64),
            cleanup: async () => { cleaned++; },
          }),
          commitVerifiedPack: async () => {
            commitCalled = true;
            throw new Error('should not be called');
          },
        },
      ),
    ).rejects.toThrow(/SHA-256/i);
    expect(commitCalled).toBe(false);
    expect(cleaned).toBe(1);
  });

  it('publishes a static bundle, serves it over HTTP, downloads, verifies, mounts, searches, and uninstalls end-to-end', async () => {
    // Load the host-agnostic publisher module at runtime so src/ tsconfig stays decoupled from tools/.
    const publisherUrl = pathToFileURL(resolve('tools/pack-publisher/src/index.mjs')).href;
    const publisher = await import(publisherUrl) as {
      buildReleaseBundle: (options: {
        specs: { sourcePath: string; assetName: string; recommended: boolean; defaultPriority: number; tags: string[] }[];
        outDir: string;
      }) => Promise<{ packCount: number; catalogPath: string }>;
    };
    const releaseDir = join(makeTempDir(), 'release');
    const installDir = join(makeTempDir(), 'installed-packs');
    await mkdir(installDir, { recursive: true });

    const staged = await publisher.buildReleaseBundle({
      specs: [
        { sourcePath: FIXTURE_CUSTOM, assetName: 'custom-home-pack.octpack.sqlite', recommended: true, defaultPriority: 100, tags: ['home'] },
        { sourcePath: FIXTURE_USDA, assetName: 'usda-fdc-starter.octpack.sqlite', recommended: false, defaultPriority: 200, tags: ['usda'] },
      ],
      outDir: releaseDir,
    });
    expect(staged.packCount).toBe(2);

    // Ensure the generated catalog JSON passes the app's strict Zod schema.
    const parsedManifest = parseRemotePackCatalog(JSON.parse(await readFile(staged.catalogPath, 'utf8')));
    expect(parsedManifest.packs.map(p => p.pack_id)).toEqual(['custom-home-pack', 'usda-fdc-starter']);

    // Serve the static folder over plain HTTP (identical contract to GitHub Releases / R2 / S3 / Nginx).
    const server = createServer((req, res) => {
      const name = (req.url ?? '/').replace(/^\/+/, '');
      const full = join(releaseDir, name);
      if (!name || !existsSync(full)) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Length', statSync(full).size);
      res.setHeader('Content-Type', name.endsWith('.json') ? 'application/json' : 'application/octet-stream');
      createReadStream(full).pipe(res);
    });
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    const catalogUrl = `http://127.0.0.1:${port}/packs-catalog.v1.json`;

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
    });

    try {
      const remoteCatalog = await fetchRemotePackCatalog(catalogUrl);
      const customEntry = remoteCatalog.packs.find(p => p.pack_id === 'custom-home-pack')!;

      const installFromRemote = (entry: RemotePackEntry) =>
        downloadVerifyAndInstallPack(entry, catalogUrl, {
          downloadToTemp: async (url) => {
            const resp = await fetch(url);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const bytes = new Uint8Array(await resp.arrayBuffer());
            const tempPath = join(installDir, `${entry.pack_id}.download.tmp`);
            await writeFile(tempPath, bytes);
            return {
              localPath: tempPath,
              sizeBytes: bytes.byteLength,
              sha256: await sha256(bytes),
              cleanup: async () => { rmSync(tempPath, { force: true }); },
            };
          },
          commitVerifiedPack: async (handle, remoteEntry, commitOptions) => {
            const finalPath = join(installDir, `${remoteEntry.pack_id}-${Date.now()}.octpack.sqlite`);
            await copyFile(handle.localPath, finalPath);
            await handle.cleanup();
            const db = createNodeSqliteDriver(finalPath, { readOnly: true });
            const meta = await validatePackDatabase(db);
            expect(meta.pack_id).toBe(remoteEntry.pack_id);
            return app.installPack(db, finalPath, commitOptions.priority, { preserveExistingSettings: true });
          },
        });

      await installFromRemote(customEntry);
      expect((await app.search('roti')).database[0]?.food.source_pack_id).toBe('custom-home-pack');

      // Re-installing (simulating an update) preserves user-customized priority and enabled state.
      await app.setPackPriority('custom-home-pack', 450);
      await app.setPackEnabled('custom-home-pack', false);
      await installFromRemote(customEntry);
      const updated = (await app.listPacks()).find(p => p.pack_id === 'custom-home-pack')!;
      expect(updated.priority).toBe(450);
      expect(updated.enabled).toBe(false);

      // Restoring a backup leaves a disabled placeholder with empty file_path; re-downloading enables it.
      const backupJson = await app.exportJson();
      await app.restoreJson(backupJson, 'replace');
      const placeholder = (await app.listPacks()).find(p => p.pack_id === 'custom-home-pack')!;
      expect(placeholder.mounted).toBe(false);
      expect(placeholder.enabled).toBe(false);
      await installFromRemote(customEntry);
      const redownloaded = (await app.listPacks()).find(p => p.pack_id === 'custom-home-pack')!;
      expect(redownloaded.mounted).toBe(true);
      expect(redownloaded.enabled).toBe(true);

      // Uninstalling unmounts and removes the pack record cleanly.
      const { removedFilePath } = await app.uninstallPack('custom-home-pack');
      expect(removedFilePath).toBeTruthy();
      expect(await app.listPacks()).toEqual([]);
      expect((await app.search('roti')).database).toEqual([]);
    } finally {
      await app.close();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
  });
});
