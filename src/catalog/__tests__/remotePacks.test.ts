import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
  downloadHttpsPackToFile,
  downloadVerifyAndInstallPack,
  fetchHttpsPackResource,
  fetchRemotePackCatalog,
  filterRemotePacks,
  FoodSourceRegistry,
  formatByteSize,
  getPackCatalogUrlError,
  isPackHttpsRequiredError,
  normalizeCatalogUrl,
  PackHttpsRequiredError,
  parseRemotePackCatalog,
  resolvePackDownloadUrls,
  streamPackResponseBody,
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

  it('enforces HTTPS-only catalog and pack asset URLs while preserving relative URLs on HTTPS', () => {
    expect(normalizeCatalogUrl('  https://example.com/packs/packs-catalog.v1.json  '))
      .toBe('https://example.com/packs/packs-catalog.v1.json');
    expect(getPackCatalogUrlError('https://example.com/packs/packs-catalog.v1.json')).toBeNull();
    expect(() => normalizeCatalogUrl('http://example.com/packs/packs-catalog.v1.json')).toThrow(PackHttpsRequiredError);
    expect(() => normalizeCatalogUrl('http://127.0.0.1:8787/packs-catalog.v1.json')).toThrow(/HTTPS/i);
    expect(() => normalizeCatalogUrl('HTTP://EXAMPLE.COM/packs-catalog.v1.json')).toThrow(PackHttpsRequiredError);
    expect(() => normalizeCatalogUrl('file:///etc/passwd')).toThrow(/protocol/i);
    expect(() => normalizeCatalogUrl('not a url')).toThrow(/valid/i);
    expect(getPackCatalogUrlError('http://legacy.lan/packs-catalog.v1.json')).toMatch(/HTTPS/i);

    const ghCatalog = 'https://github.com/dubeyKartikay/OpenCalorieTracker/releases/latest/download/packs-catalog.v1.json';
    const r2Catalog = 'https://packs.example.com/v1/packs-catalog.v1.json';

    expect(resolvePackDownloadUrls({ urls: ['india-curated.octpack.sqlite', 'https://mirror.example.org/india.sqlite'] }, ghCatalog)).toEqual([
      'https://github.com/dubeyKartikay/OpenCalorieTracker/releases/latest/download/india-curated.octpack.sqlite',
      'https://mirror.example.org/india.sqlite',
    ]);
    expect(resolvePackDownloadUrls({
      urls: [
        'india-curated.octpack.sqlite',
        './nested/south-asian.octpack.sqlite',
        '../shared/european.octpack.sqlite',
        '/root/all-in-one.octpack.sqlite',
      ],
    }, r2Catalog)).toEqual([
      'https://packs.example.com/v1/india-curated.octpack.sqlite',
      'https://packs.example.com/v1/nested/south-asian.octpack.sqlite',
      'https://packs.example.com/shared/european.octpack.sqlite',
      'https://packs.example.com/root/all-in-one.octpack.sqlite',
    ]);
    expect(() => resolvePackDownloadUrls({ urls: ['http://insecure.example.com/india.sqlite'] }, r2Catalog))
      .toThrow(PackHttpsRequiredError);
    expect(() => resolvePackDownloadUrls({
      urls: ['https://packs.example.com/v1/ok.sqlite', 'http://insecure.example.com/bad.sqlite'],
    }, r2Catalog)).toThrow(PackHttpsRequiredError);
    expect(() => resolvePackDownloadUrls({ urls: ['file:///tmp/evil.sqlite'] }, r2Catalog)).toThrow(/protocol/i);
    expect(() => resolvePackDownloadUrls({ urls: ['india-curated.octpack.sqlite'] }, 'http://insecure.example.com/packs-catalog.v1.json'))
      .toThrow(PackHttpsRequiredError);
  });

  it('rejects HTTP manifest and HTTP asset URLs before making any network request', async () => {
    let httpServerHits = 0;
    const server = createServer((_req, res) => {
      httpServerHits++;
      res.statusCode = 200;
      res.end('{}');
    });
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    const httpCatalogUrl = `http://127.0.0.1:${port}/packs-catalog.v1.json`;
    const httpAssetUrl = `http://127.0.0.1:${port}/custom-home-pack.octpack.sqlite`;

    try {
      let fetchCalls = 0;
      const guardedFetch: typeof globalThis.fetch = async (input, init) => {
        fetchCalls++;
        return fetch(input, init);
      };

      await expect(fetchRemotePackCatalog(httpCatalogUrl, { fetchImpl: guardedFetch }))
        .rejects.toThrow(PackHttpsRequiredError);
      expect(fetchCalls).toBe(0);
      expect(httpServerHits).toBe(0);

      let downloadCalls = 0;
      const badEntry: RemotePackEntry = {
        pack_id: 'http-pack',
        name: 'Insecure Pack',
        description: null,
        version: '1.0.0',
        kind: 'custom',
        region: null,
        food_count: 10,
        schema_version: 2,
        license: 'CC0-1.0',
        attribution_text: 'Test',
        attribution_url: null,
        size_bytes: 8,
        sha256: 'a'.repeat(64),
        urls: [httpAssetUrl],
        tags: [],
        recommended: false,
        default_priority: 200,
        built_at: null,
      };

      await expect(
        downloadVerifyAndInstallPack(badEntry, 'https://packs.example.com/packs-catalog.v1.json', {
          downloadToTemp: async () => {
            downloadCalls++;
            throw new Error('must not be called');
          },
          commitVerifiedPack: async () => {
            throw new Error('must not be called');
          },
        }),
      ).rejects.toThrow(PackHttpsRequiredError);
      expect(downloadCalls).toBe(0);
      expect(httpServerHits).toBe(0);
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
  });

  it('fails closed on HTTPS-to-HTTP redirects, opaque browser redirects, and non-HTTPS final URLs without following HTTP', async () => {
    let httpHits = 0;
    const httpServer = createServer((_req, res) => {
      httpHits++;
      res.statusCode = 200;
      res.end('should-never-be-fetched');
    });
    await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', () => resolveListen()));
    const httpPort = (httpServer.address() as AddressInfo).port;
    const httpTarget = `http://127.0.0.1:${httpPort}/downgraded`;

    try {
      // 1. Direct HTTPS -> HTTP redirect on catalog fetch fails closed without following.
      const seenRequests: { url: string; redirect: RequestRedirect | undefined }[] = [];
      const downgradeCatalogFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        seenRequests.push({ url, redirect: init?.redirect });
        if (url === 'https://packs.example.com/packs-catalog.v1.json') {
          return new Response(null, { status: 302, headers: { location: httpTarget } });
        }
        return fetch(url, init);
      };

      await expect(
        fetchRemotePackCatalog('https://packs.example.com/packs-catalog.v1.json', { fetchImpl: downgradeCatalogFetch }),
      ).rejects.toThrow(PackHttpsRequiredError);
      expect(seenRequests).toEqual([
        { url: 'https://packs.example.com/packs-catalog.v1.json', redirect: 'manual' },
      ]);
      expect(httpHits).toBe(0);

      // 2. Multi-hop HTTPS -> HTTPS -> HTTP redirect follows only HTTPS and blocks before HTTP.
      const multiHopUrls: string[] = [];
      const multiHopFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        multiHopUrls.push(url);
        expect(init?.redirect).toBe('manual');
        if (url === 'https://packs.example.com/start.sqlite') {
          return new Response(null, { status: 301, headers: { location: 'https://cdn.example.com/hop1.sqlite' } });
        }
        if (url === 'https://cdn.example.com/hop1.sqlite') {
          return new Response(null, { status: 307, headers: { location: httpTarget } });
        }
        throw new Error(`Unexpected request to ${url}`);
      };

      await expect(
        fetchHttpsPackResource('https://packs.example.com/start.sqlite', { fetchImpl: multiHopFetch }),
      ).rejects.toThrow(PackHttpsRequiredError);
      expect(multiHopUrls).toEqual([
        'https://packs.example.com/start.sqlite',
        'https://cdn.example.com/hop1.sqlite',
      ]);
      expect(httpHits).toBe(0);

      // 3. Pack download preserves PackHttpsRequiredError through downloadVerifyAndInstallPack.
      const entry: RemotePackEntry = {
        pack_id: 'redirect-pack',
        name: 'Redirect Pack',
        description: null,
        version: '1.0.0',
        kind: 'custom',
        region: null,
        food_count: 5,
        schema_version: 2,
        license: 'CC0-1.0',
        attribution_text: 'Test',
        attribution_url: null,
        size_bytes: 8,
        sha256: 'a'.repeat(64),
        urls: ['pack.sqlite'],
        tags: [],
        recommended: false,
        default_priority: 200,
        built_at: null,
      };
      let commitCalled = false;
      try {
        await downloadVerifyAndInstallPack(entry, 'https://packs.example.com/packs-catalog.v1.json', {
          downloadToTemp: async (url, dlOptions) => {
            await fetchHttpsPackResource(url, {
              fetchImpl: async () => new Response(null, { status: 302, headers: { location: httpTarget } }),
              signal: dlOptions.signal,
            });
            throw new Error('unreachable');
          },
          commitVerifiedPack: async () => {
            commitCalled = true;
            throw new Error('unreachable');
          },
        });
        expect.unreachable('Expected HTTPS-to-HTTP redirect to fail closed');
      } catch (err) {
        expect(isPackHttpsRequiredError(err)).toBe(true);
      }
      expect(commitCalled).toBe(false);
      expect(httpHits).toBe(0);

      // 4. Web browser opaqueredirect (status 0, type 'opaqueredirect', no Location) fails closed.
      const opaqueFetch: typeof globalThis.fetch = async (_input, init) => {
        expect(init?.redirect).toBe('manual');
        return {
          type: 'opaqueredirect',
          status: 0,
          ok: false,
          url: '',
          headers: new Headers(),
          body: null,
        } as unknown as Response;
      };
      await expect(
        fetchHttpsPackResource('https://packs.example.com/packs-catalog.v1.json', { fetchImpl: opaqueFetch }),
      ).rejects.toThrow(PackHttpsRequiredError);

      // 5. Defense-in-depth: rejects non-HTTPS response.url if a transport ignored redirect: 'manual'.
      let bodyCancelled = false;
      const leakyFetch: typeof globalThis.fetch = async () => ({
        type: 'basic',
        status: 200,
        ok: true,
        url: httpTarget,
        headers: new Headers(),
        body: { cancel: async () => { bodyCancelled = true; } },
      } as unknown as Response);
      await expect(
        fetchHttpsPackResource('https://packs.example.com/packs-catalog.v1.json', { fetchImpl: leakyFetch }),
      ).rejects.toThrow(PackHttpsRequiredError);
      expect(bodyCancelled).toBe(true);
    } finally {
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()));
    }
  });

  it('handles legacy stored HTTP custom catalog sources gracefully without deleting user data', async () => {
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
      // Seed user data: an installed pack, a custom food, and a legacy HTTP catalog preference.
      await app.installPack(createNodeSqliteDriver(FIXTURE_CUSTOM, { readOnly: true }), FIXTURE_CUSTOM, 100);
      await app.saveCustomFood({
        id: 'user:homemade-dal',
        name: 'Homemade Dal',
        prep_state: 'cooked',
        basis: 'per_serving',
        serving_g: 200,
        provenance_kind: 'user',
        nutrients: { kcal: 240, protein_g: 14, carbs_g: 34, fat_g: 5, fiber_g: 7 },
      });
      const legacyUrl = 'http://192.168.1.50:8787/packs-catalog.v1.json';
      await userDb.runAsync(
        'INSERT INTO preferences(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',
        'packCatalogUrl',
        JSON.stringify(legacyUrl),
        new Date().toISOString(),
      );

      // Reading preferences and unrelated updates must succeed without deleting the legacy value or user data.
      const prefs = await app.getPreferences();
      expect(prefs.packCatalogUrl).toBe(legacyUrl);
      expect(getPackCatalogUrlError(prefs.packCatalogUrl!)).toMatch(/HTTPS/i);

      await app.updatePreferences({ energyUnit: 'kJ' });
      const afterUnitChange = await app.getPreferences();
      expect(afterUnitChange.energyUnit).toBe('kJ');
      expect(afterUnitChange.packCatalogUrl).toBe(legacyUrl);

      // Existing offline/installed packs and custom foods remain intact and searchable.
      expect((await app.listPacks()).map(p => p.pack_id)).toEqual(['custom-home-pack']);
      expect((await app.search('roti')).database[0]?.food.source_pack_id).toBe('custom-home-pack');
      expect((await app.search('Homemade Dal')).yours[0]?.food.name).toBe('Homemade Dal');

      // Saving a new HTTP catalog URL is rejected; resetting to default or saving HTTPS works.
      await expect(app.updatePreferences({ packCatalogUrl: 'http://other.example/packs-catalog.v1.json' }))
        .rejects.toThrow(PackHttpsRequiredError);
      expect((await app.getPreferences()).packCatalogUrl).toBe(legacyUrl);

      await app.updatePreferences({ packCatalogUrl: 'https://packs.example.com/packs-catalog.v1.json' });
      expect((await app.getPreferences()).packCatalogUrl).toBe('https://packs.example.com/packs-catalog.v1.json');

      await app.updatePreferences({ packCatalogUrl: null });
      expect((await app.getPreferences()).packCatalogUrl).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('cancels the transfer and cleans temp state without masking original errors when file create/open/write/cleanup fail', async () => {
    const makeStreamingFetch = (options: {
      onSignal?: (signal: AbortSignal | null | undefined) => void;
      onBodyCancel?: () => Promise<void> | void;
      chunks?: Uint8Array[];
    }): typeof globalThis.fetch => async (_input, init) => {
      options.onSignal?.(init?.signal);
      let index = 0;
      const chunks = options.chunks ?? [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])];
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index < chunks.length) {
            controller.enqueue(chunks[index++]!);
          } else {
            controller.close();
          }
        },
        async cancel() {
          await options.onBodyCancel?.();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(chunks.reduce((sum, c) => sum + c.byteLength, 0)) },
      });
    };

    // 1. tempFile.create() throws after 200 OK -> transfer signal aborted, body cancelled, temp deleted, original error preserved.
    let createAbortSignal: AbortSignal | null | undefined;
    let createBodyCancelled = false;
    let createTempDeleted = false;
    await expect(
      downloadHttpsPackToFile('https://packs.example.com/pack.sqlite', {
        fetchImpl: makeStreamingFetch({
          onSignal: signal => { createAbortSignal = signal; },
          onBodyCancel: () => { createBodyCancelled = true; },
        }),
        createTempFile: () => ({
          uri: 'file:///tmp/pack.tmp',
          create: () => { throw new Error('ENOSPC: no space left on device'); },
          openForWrite: () => { throw new Error('should not open'); },
          digestSha256: async () => '0'.repeat(64),
        }),
        deleteTemp: async () => { createTempDeleted = true; },
      }),
    ).rejects.toThrow('ENOSPC: no space left on device');
    expect(createAbortSignal?.aborted).toBe(true);
    expect(createBodyCancelled).toBe(true);
    expect(createTempDeleted).toBe(true);

    // 2. tempFile.openForWrite() throws after create() -> transfer cancelled, temp deleted, original error preserved even if cancel & delete reject.
    let openAbortSignal: AbortSignal | null | undefined;
    let openBodyCancelAttempted = false;
    let openDeleteAttempted = false;
    await expect(
      downloadHttpsPackToFile('https://packs.example.com/pack.sqlite', {
        fetchImpl: makeStreamingFetch({
          onSignal: signal => { openAbortSignal = signal; },
          onBodyCancel: async () => {
            openBodyCancelAttempted = true;
            throw new Error('cancel stream failed');
          },
        }),
        createTempFile: () => ({
          uri: 'file:///tmp/pack.tmp',
          create: () => {},
          openForWrite: () => { throw new Error('EACCES: permission denied'); },
          digestSha256: async () => '0'.repeat(64),
        }),
        deleteTemp: async () => {
          openDeleteAttempted = true;
          throw new Error('unlink failed');
        },
      }),
    ).rejects.toThrow('EACCES: permission denied');
    expect(openAbortSignal?.aborted).toBe(true);
    expect(openBodyCancelAttempted).toBe(true);
    expect(openDeleteAttempted).toBe(true);

    // 3. writeBytes throws mid-stream while reader.cancel, handle.close, and deleteTemp ALL throw -> original write error is never masked.
    let writeAbortSignal: AbortSignal | null | undefined;
    let writeCancelAttempted = false;
    let writeCloseAttempted = false;
    let writeDeleteAttempted = false;
    await expect(
      downloadHttpsPackToFile('https://packs.example.com/pack.sqlite', {
        fetchImpl: makeStreamingFetch({
          onSignal: signal => { writeAbortSignal = signal; },
          onBodyCancel: async () => {
            writeCancelAttempted = true;
            throw new Error('reader cancel error');
          },
        }),
        createTempFile: () => ({
          uri: 'file:///tmp/pack.tmp',
          create: () => {},
          openForWrite: () => ({
            writeBytes: async () => { throw new Error('EIO: disk write error'); },
            close: () => {
              writeCloseAttempted = true;
              throw new Error('close descriptor error');
            },
          }),
          digestSha256: async () => '0'.repeat(64),
        }),
        deleteTemp: async () => {
          writeDeleteAttempted = true;
          throw new Error('temp delete error');
        },
      }),
    ).rejects.toThrow('EIO: disk write error');
    expect(writeAbortSignal?.aborted).toBe(true);
    expect(writeCancelAttempted).toBe(true);
    expect(writeCloseAttempted).toBe(true);
    expect(writeDeleteAttempted).toBe(true);

    // 4. External AbortSignal mid-stream closes handle, cancels transfer, and cleans temp file.
    const externalAbort = new AbortController();
    let abortedCloseCount = 0;
    let abortedDeleteCount = 0;
    let abortedSignalObserved: AbortSignal | null | undefined;
    await expect(
      downloadHttpsPackToFile('https://packs.example.com/pack.sqlite', {
        signal: externalAbort.signal,
        fetchImpl: makeStreamingFetch({
          onSignal: signal => { abortedSignalObserved = signal; },
          chunks: [new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5, 6])],
        }),
        createTempFile: () => ({
          uri: 'file:///tmp/pack.tmp',
          create: () => {},
          openForWrite: () => ({
            writeBytes: async () => {
              externalAbort.abort();
            },
            close: () => { abortedCloseCount++; },
          }),
          digestSha256: async () => '0'.repeat(64),
        }),
        deleteTemp: async () => { abortedDeleteCount++; },
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(abortedSignalObserved?.aborted).toBe(true);
    expect(abortedCloseCount).toBe(1);
    expect(abortedDeleteCount).toBe(1);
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
    expect(formatByteSize(1_855_488)).toBe(`${(1.8).toLocaleString()} MB`);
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

  it('publishes a static bundle, serves it over HTTPS with relative assets and HTTPS redirect, downloads, verifies, mounts, searches, and uninstalls end-to-end', async () => {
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

    // Ensure the generated catalog JSON passes the app's strict Zod schema and uses relative asset URLs.
    const parsedManifest = parseRemotePackCatalog(JSON.parse(await readFile(staged.catalogPath, 'utf8')));
    expect(parsedManifest.packs.map(p => p.pack_id)).toEqual(['custom-home-pack', 'usda-fdc-starter']);
    expect(parsedManifest.packs.map(p => p.urls)).toEqual([
      ['custom-home-pack.octpack.sqlite'],
      ['usda-fdc-starter.octpack.sqlite'],
    ]);

    // Simulate a static HTTPS host (like GitHub Releases -> release-assets CDN HTTPS redirect).
    const catalogUrl = 'https://packs.example.com/releases/download/packs-v1/packs-catalog.v1.json';
    const httpsFetch: typeof globalThis.fetch = async (input, init) => {
      const requested = new URL(String(input));
      expect(requested.protocol).toBe('https:');
      expect(init?.redirect).toBe('manual');
      const name = requested.pathname.split('/').pop() ?? '';
      if (requested.hostname === 'packs.example.com') {
        return new Response(null, {
          status: 302,
          headers: { location: `https://cdn.packs.example.com/assets/${name}` },
        });
      }
      const full = join(releaseDir, name);
      if (requested.hostname !== 'cdn.packs.example.com' || !name || !existsSync(full)) {
        return new Response('Not found', { status: 404 });
      }
      const bytes = await readFile(full);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const mid = Math.floor(bytes.byteLength / 2);
          controller.enqueue(bytes.subarray(0, mid));
          controller.enqueue(bytes.subarray(mid));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-length': String(bytes.byteLength),
          'content-type': name.endsWith('.json') ? 'application/json' : 'application/octet-stream',
        },
      });
    };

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
      const remoteCatalog = await fetchRemotePackCatalog(catalogUrl, { fetchImpl: httpsFetch });
      const customEntry = remoteCatalog.packs.find(p => p.pack_id === 'custom-home-pack')!;

      const installFromRemote = (entry: RemotePackEntry) =>
        downloadVerifyAndInstallPack(entry, catalogUrl, {
          downloadToTemp: async (url, dlOptions) => {
            const resp = await fetchHttpsPackResource(url, { fetchImpl: httpsFetch, signal: dlOptions.signal });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const chunks: Uint8Array[] = [];
            const { bytesWritten } = await streamPackResponseBody(
              resp,
              chunk => { chunks.push(chunk); },
              { signal: dlOptions.signal, onProgress: dlOptions.onProgress, coalesceBytes: 64 * 1024 },
            );
            const bytes = new Uint8Array(bytesWritten);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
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
    }
  });

  it('consolidates all 75 world cuisines into 7 broad regions, deduplicates South Asian foods cleanly, and interpolates catalog counts', async () => {
    const broadUrl = pathToFileURL(resolve('tools/pack-publisher/src/buildBroadPacks.mjs')).href;
    const broad = await import(broadUrl) as {
      BROAD_REGIONAL_PACKS: { packId: string; cuisines: string[] }[];
      CUISINE_TO_REGION_PACK_ID: Map<string, string>;
      mergeSouthAsianFoods: (curated: unknown[], world: unknown[]) => {
        foods: { id: string; name: string; aliases: { alias: string; lang: string | null }[] }[];
        stats: { addedFromWorld: number; skippedById: number; skippedByNameNorm: number; mergedAliases: number };
      };
      partitionWorldFoodsByBroadRegion: (foods: { id: string; category: string }[]) => Map<string, unknown[]>;
    };

    expect(broad.BROAD_REGIONAL_PACKS).toHaveLength(7);
    expect(broad.CUISINE_TO_REGION_PACK_ID.size).toBe(75);
    expect(broad.CUISINE_TO_REGION_PACK_ID.get('Italian')).toBe('european');
    expect(broad.CUISINE_TO_REGION_PACK_ID.get('Indian')).toBe('south-asian');
    expect(broad.CUISINE_TO_REGION_PACK_ID.get('Japanese')).toBe('east-southeast-asian');
    expect(broad.CUISINE_TO_REGION_PACK_ID.get('Mexican')).toBe('latin-american-caribbean');
    expect(broad.CUISINE_TO_REGION_PACK_ID.get('American')).toBe('north-american-oceania');
    expect(broad.CUISINE_TO_REGION_PACK_ID.get('Lebanese')).toBe('middle-eastern-north-african');
    expect(broad.CUISINE_TO_REGION_PACK_ID.get('Nigerian')).toBe('sub-saharan-african');

    const baseFood = (overrides: Record<string, unknown>) => ({
      id: 'indic:1',
      name: 'Naan',
      brand: null,
      category: 'Indian Bread & Roti',
      prep_state: 'prepared',
      basis: 'per_serving',
      serving_g: 100,
      serving_ml: null,
      kcal: 270,
      protein_g: 8,
      carbs_g: 48,
      fat_g: 5,
      fiber_g: 2,
      sugar_g: 3,
      sat_fat_g: 1,
      sodium_mg: 300,
      calcium_mg: 50,
      iron_mg: 2,
      potassium_mg: 120,
      quality_score: 1,
      aliases: [{ alias: 'Plain Naan', lang: null }],
      units: [{ label: '1 serving', grams: 100, ml: null }],
      barcodes: [],
      ...overrides,
    });

    const merged = broad.mergeSouthAsianFoods(
      [
        baseFood({ id: 'indic:1', name: 'Naan' }),
        baseFood({ id: 'recipedb:99', name: 'Rajma' }),
      ],
      [
        // Exact ID overlap -> skipped, unique alias merged
        baseFood({ id: 'recipedb:99', name: 'Rajma Masala', category: 'Indian · Curry & Stew', aliases: [{ alias: 'Red Bean Curry', lang: null }] }),
        // Same normalized name in Indian cuisine -> skipped, unique alias merged
        baseFood({ id: 'recipedb:100', name: 'naan', category: 'Indian · Bread & Baked', aliases: [{ alias: 'Tandoori Naan', lang: null }] }),
        // Distinct Indian dish -> kept
        baseFood({ id: 'recipedb:101', name: 'Malabar Parotta', category: 'Indian · Bread & Baked', aliases: [] }),
        // Non-Indian South Asian dish with same name -> kept (distinct cuisine)
        baseFood({ id: 'recipedb:102', name: 'Naan', category: 'Pakistani · Bread & Baked', aliases: [] }),
      ],
    );

    expect(merged.stats.skippedById).toBe(1);
    expect(merged.stats.skippedByNameNorm).toBe(1);
    expect(merged.stats.addedFromWorld).toBe(2);
    expect(merged.stats.mergedAliases).toBe(2);
    expect(merged.foods.map(f => f.id)).toEqual(['indic:1', 'recipedb:99', 'recipedb:101', 'recipedb:102']);
    expect(merged.foods.find(f => f.id === 'indic:1')?.aliases.map(a => a.alias)).toContain('Tandoori Naan');
    expect(merged.foods.find(f => f.id === 'recipedb:99')?.aliases.map(a => a.alias)).toContain('Red Bean Curry');

    expect(() =>
      broad.partitionWorldFoodsByBroadRegion([{ id: 'x:1', category: 'Martian · Soup' }]),
    ).toThrow(/Unmapped cuisines/i);

    const publisherUrl = pathToFileURL(resolve('tools/pack-publisher/src/index.mjs')).href;
    const publisher = await import(publisherUrl) as {
      buildReleaseBundle: (options: {
        specs: { sourcePath: string; assetName: string; description: string; recommended: boolean; defaultPriority: number; tags: string[] }[];
        outDir: string;
      }) => Promise<{ catalog: { packs: { description: string | null; food_count: number }[] } }>;
    };
    const staged = await publisher.buildReleaseBundle({
      specs: [
        {
          sourcePath: FIXTURE_CUSTOM,
          assetName: 'custom-home-pack.octpack.sqlite',
          description: 'Pack with {food_count} validated foods.',
          recommended: true,
          defaultPriority: 100,
          tags: ['home'],
        },
      ],
      outDir: join(makeTempDir(), 'interp-release'),
    });
    const entry = staged.catalog.packs[0]!;
    expect(entry.description).toBe(`Pack with ${entry.food_count.toLocaleString('en-US')} validated foods.`);
  });

  it('validates the staged 9-pack broad-cuisine + AIO release bundle and searches all-in-one when built locally', async () => {
    const catalogPath = resolve('dist/pack-release/packs-catalog.v1.json');
    const aioPath = resolve('dist/pack-release/all-in-one.octpack.sqlite');
    if (!existsSync(catalogPath) || !existsSync(aioPath)) return;

    const catalog = parseRemotePackCatalog(JSON.parse(await readFile(catalogPath, 'utf8')));
    expect(catalog.packs.map(p => p.pack_id)).toEqual([
      'all-in-one',
      'south-asian',
      'indian-restaurants',
      'east-southeast-asian',
      'european',
      'north-american-oceania',
      'latin-american-caribbean',
      'middle-eastern-north-african',
      'sub-saharan-african',
    ]);
    expect(catalog.packs.every(p => p.schema_version === 2)).toBe(true);

    // Searching by specific country/cuisine tag resolves the right broad pack.
    expect(filterRemotePacks(catalog.packs, { filter: 'all', query: 'italian' }).map(p => p.pack_id)).toEqual(['european']);
    expect(filterRemotePacks(catalog.packs, { filter: 'all', query: 'thai' }).map(p => p.pack_id)).toEqual(['east-southeast-asian']);
    expect(filterRemotePacks(catalog.packs, { filter: 'all', query: 'mexican' }).map(p => p.pack_id)).toEqual(['latin-american-caribbean']);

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
      await app.installPack(createNodeSqliteDriver(aioPath, { readOnly: true }), aioPath, 100);
      expect((await app.search('palak paneer', { limit: 5 })).database.length).toBeGreaterThan(0);
      expect((await app.search('mcspicy', { limit: 5 })).database.some(r => r.food.brand !== null)).toBe(true);
      expect((await app.search('carbonara', { limit: 5 })).database.length).toBeGreaterThan(0);
      expect((await app.search('pad thai', { limit: 5 })).database.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});
