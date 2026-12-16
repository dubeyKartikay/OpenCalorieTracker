import { z } from 'zod';
import type { PackMeta } from '../domain';
import type { InstalledPack } from '../storage';

export const REMOTE_PACK_CATALOG_SCHEMA_VERSION = 1;

/**
 * Default static catalog URL. Uses a dedicated fixed GitHub release tag (`packs-v1`) today
 * so pre-releases and future app binary releases never break `/releases/latest` resolution.
 * Any static HTTPS host (Cloudflare R2, S3, GitHub Pages, Nginx, Caddy) serving
 * the same JSON schema works identically without app code changes.
 */
export const DEFAULT_PACK_CATALOG_URL =
  'https://github.com/dubeyKartikay/OpenCalorieTracker/releases/download/packs-v1/packs-catalog.v1.json';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 10;
const PROGRESS_THROTTLE_MS = 100;

function cancelResponseBodySafely(response: Response | null | undefined): void {
  if (!response) return;
  try {
    const cancelPromise = response.body?.cancel?.();
    if (cancelPromise && typeof cancelPromise.catch === 'function') {
      void cancelPromise.catch(() => {});
    }
  } catch {
    // Ignore body cancellation failures so cleanup never masks an earlier error.
  }
}

async function cancelResponseBodyAsync(response: Response | null | undefined): Promise<void> {
  if (!response) return;
  try {
    await response.body?.cancel?.();
  } catch {
    // Ignore body cancellation failures so cleanup never masks an earlier error.
  }
}

export interface PackTempFileHandle {
  writeBytes(chunk: Uint8Array): Promise<void>;
  close(): void | Promise<void>;
}

export interface PackTempFile {
  readonly uri: string;
  readonly size?: number | null | undefined;
  create(options: { overwrite: boolean; intermediates: boolean }): void;
  openForWrite(): PackTempFileHandle;
  digestSha256(): Promise<string>;
}

export class PackHttpsRequiredError extends Error {
  readonly code = 'PACK_HTTPS_REQUIRED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PackHttpsRequiredError';
  }
}

export function isPackHttpsRequiredError(error: unknown): error is PackHttpsRequiredError {
  return (
    error instanceof PackHttpsRequiredError
    || (
      error instanceof Error
      && (
        error.name === 'PackHttpsRequiredError'
        || (error as { code?: unknown }).code === 'PACK_HTTPS_REQUIRED'
      )
    )
  );
}

const nonEmptyText = z.string().trim().min(1);
const sha256Hex = z.string().trim().regex(/^[a-fA-F0-9]{64}$/, 'Expected 64-character hex SHA-256 digest')
  .transform(value => value.toLowerCase());

export const remotePackEntrySchema = z.strictObject({
  pack_id: nonEmptyText,
  name: nonEmptyText,
  description: z.string().trim().nullable().default(null),
  version: nonEmptyText,
  kind: z.enum(['reference', 'branded', 'regional', 'custom']),
  region: nonEmptyText.nullable().default(null),
  food_count: z.int().positive(),
  schema_version: z.int().positive(),
  license: nonEmptyText,
  attribution_text: nonEmptyText,
  attribution_url: z.url().nullable().default(null),
  size_bytes: z.int().positive(),
  sha256: sha256Hex,
  /**
   * Relative paths (resolved against the HTTPS catalog JSON URL) or absolute https:// URLs.
   * Multiple URLs act as ordered mirrors: if mirror 0 fails, the installer tries mirror 1, etc.
   */
  urls: z.array(nonEmptyText).min(1),
  tags: z.array(nonEmptyText).default([]),
  recommended: z.boolean().default(false),
  default_priority: z.number().finite().default(200),
  built_at: z.iso.datetime({ offset: true }).nullable().default(null),
});

export const remotePackCatalogSchema = z.strictObject({
  schema_version: z.literal(REMOTE_PACK_CATALOG_SCHEMA_VERSION),
  catalog_id: nonEmptyText,
  name: nonEmptyText,
  description: z.string().trim().nullable().default(null),
  updated_at: z.iso.datetime({ offset: true }),
  packs: z.array(remotePackEntrySchema).min(1),
});

export type RemotePackEntry = z.infer<typeof remotePackEntrySchema>;
export type RemotePackCatalog = z.infer<typeof remotePackCatalogSchema>;

export interface PackDownloadProgress {
  packId: string;
  phase: 'downloading' | 'verifying' | 'installing';
  bytesWritten: number;
  totalBytes: number;
  mirrorIndex: number;
  mirrorCount: number;
}

export type RemotePackInstallStatus = 'installed' | 'update_available' | 'missing_file' | 'not_installed';

export interface RemotePackDownloadHandle {
  /** Local file URI (native) or opaque key (web) where the payload was written. */
  localPath: string;
  /** Actual byte size of the downloaded file. */
  sizeBytes: number;
  /** Lowercase hex SHA-256 digest computed over the downloaded file. */
  sha256: string;
  /** Cleanup temporary download file on error or after move/install. */
  cleanup(): Promise<void>;
}

/**
 * Host- and platform-agnostic transport contract for downloading & installing remote packs.
 * Native uses Expo FileSystem DownloadTask + native SHA-256; Web uses fetch + Web Crypto;
 * Tests inject an in-memory or local-file transport.
 */
export interface RemotePackInstallerTransport {
  downloadToTemp(
    url: string,
    options: {
      expectedBytes: number;
      signal?: AbortSignal | undefined;
      onProgress?: ((bytesWritten: number, totalBytes: number) => void) | undefined;
    },
  ): Promise<RemotePackDownloadHandle>;
  /** Promote a verified temp download into durable storage and mount/register it in the app. */
  commitVerifiedPack(
    handle: RemotePackDownloadHandle,
    entry: RemotePackEntry,
    options: { priority: number },
  ): Promise<PackMeta>;
}

export interface RemotePackManager {
  defaultCatalogUrl: string;
  fetchCatalog(catalogUrl?: string, signal?: AbortSignal): Promise<RemotePackCatalog>;
  downloadAndInstallPack(
    entry: RemotePackEntry,
    catalogUrl: string,
    options?: {
      priority?: number | undefined;
      signal?: AbortSignal | undefined;
      onProgress?: ((progress: PackDownloadProgress) => void) | undefined;
    },
  ): Promise<PackMeta>;
  uninstallPack(packId: string): Promise<void>;
}

function assertHttpsUrl(rawUrl: string, kind: 'catalog' | 'asset' | 'redirect'): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    if (kind === 'catalog') throw new Error('Catalog URL cannot be empty');
    throw new PackHttpsRequiredError('Pack URL cannot be empty. Custom food packs require HTTPS.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    if (kind === 'catalog') throw new Error('Enter a valid https:// pack catalog URL');
    throw new PackHttpsRequiredError('Invalid pack URL. Custom food packs require HTTPS.');
  }
  if (parsed.protocol !== 'https:') {
    if (kind === 'catalog') {
      throw new PackHttpsRequiredError(
        parsed.protocol === 'http:'
          ? 'Custom food pack catalogs require HTTPS (https://). HTTP sources are not supported.'
          : `Unsupported catalog URL protocol: ${parsed.protocol} (HTTPS is required)`,
      );
    }
    if (kind === 'redirect') {
      throw new PackHttpsRequiredError(
        parsed.protocol === 'http:'
          ? 'Blocked redirect to insecure HTTP URL. Custom food packs require HTTPS.'
          : `Blocked redirect to unsupported protocol: ${parsed.protocol} (HTTPS is required)`,
      );
    }
    throw new PackHttpsRequiredError(
      parsed.protocol === 'http:'
        ? 'Pack download URLs must use HTTPS (http:// is not supported).'
        : `Unsupported pack download protocol in catalog: ${parsed.protocol} (HTTPS is required)`,
    );
  }
  return parsed.toString();
}

/** Validate and normalize a user- or build-configured catalog URL (https:// only). */
export function normalizeCatalogUrl(rawUrl: string): string {
  return assertHttpsUrl(rawUrl, 'catalog');
}

/** Return a user-facing validation error if a stored catalog URL is not a valid HTTPS URL. */
export function getPackCatalogUrlError(rawUrl: string): string | null {
  try {
    normalizeCatalogUrl(rawUrl);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'Enter a valid https:// pack catalog URL';
  }
}

/**
 * Resolve every entry URL against the HTTPS manifest URL so static folders can move freely
 * between GitHub Releases, Cloudflare R2, S3, GitHub Pages, or self-hosted HTTPS servers.
 * Rejects any resolved non-HTTPS URL before any network request is made.
 */
export function resolvePackDownloadUrls(entry: Pick<RemotePackEntry, 'urls'>, catalogUrl: string): string[] {
  const base = normalizeCatalogUrl(catalogUrl);
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of entry.urls) {
    let url: URL;
    try {
      url = new URL(raw, base);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:') {
      throw new PackHttpsRequiredError(
        url.protocol === 'http:'
          ? 'Pack download URLs must use HTTPS (http:// is not supported).'
          : `Unsupported pack download protocol in catalog: ${url.protocol} (HTTPS is required)`,
      );
    }
    const href = url.toString();
    if (!seen.has(href)) {
      seen.add(href);
      resolved.push(href);
    }
  }
  if (resolved.length === 0) {
    throw new Error('Pack catalog entry contains no valid download URLs');
  }
  return resolved;
}

export function parseRemotePackCatalog(rawJson: unknown): RemotePackCatalog {
  const parsed = remotePackCatalogSchema.parse(rawJson);
  const seenIds = new Set<string>();
  for (const pack of parsed.packs) {
    if (seenIds.has(pack.pack_id)) {
      throw new Error(`Pack catalog contains duplicate pack_id: ${pack.pack_id}`);
    }
    seenIds.add(pack.pack_id);
  }
  return parsed;
}

/**
 * Fetch a remote food-pack resource over HTTPS only, using `redirect: 'manual'` so redirects to
 * non-HTTPS URLs are never followed. Follows verified HTTPS-to-HTTPS redirects up to `maxRedirects`
 * when the transport exposes the Location header (native `expo/fetch`, Node `fetch`), and fails
 * closed on opaque browser redirects (`opaqueredirect`) where the redirect target cannot be verified.
 */
export async function fetchHttpsPackResource(
  url: string,
  options: {
    fetchImpl?: typeof globalThis.fetch | undefined;
    headers?: Record<string, string> | undefined;
    signal?: AbortSignal | undefined;
    maxRedirects?: number | undefined;
    urlKind?: 'catalog' | 'asset' | undefined;
  } = {},
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (!fetchFn) throw new Error('Network fetch is unavailable in this environment');

  let currentUrl = assertHttpsUrl(url, options.urlKind ?? 'asset');
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.signal?.aborted) {
      throw new Error('Download cancelled');
    }

    const response = await fetchFn(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    // In web browsers, `redirect: 'manual'` yields an `opaqueredirect` response (status 0, no
    // readable Location header). Fail closed without following the redirect.
    if (response.type === 'opaqueredirect' || (response.status === 0 && !response.ok)) {
      cancelResponseBodySafely(response);
      throw new PackHttpsRequiredError(
        'Blocked unverified redirect while loading food pack. Browser previews require a direct HTTPS URL (without redirects) with CORS enabled.',
      );
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      cancelResponseBodySafely(response);
      const location = response.headers?.get('location')?.trim();
      if (!location) {
        throw new Error(`Pack server returned redirect (HTTP ${response.status}) without a Location header`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new PackHttpsRequiredError('Blocked redirect to invalid URL. Custom food packs require HTTPS.');
      }
      if (nextUrl.protocol !== 'https:') {
        assertHttpsUrl(nextUrl.toString(), 'redirect');
      }
      if (hop >= maxRedirects) {
        throw new Error('Too many redirects while loading food pack');
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    // Defense-in-depth: if an underlying fetch implementation ignored `redirect: 'manual'` and
    // followed a redirect to a non-HTTPS URL, reject the response immediately.
    if (response.url) {
      let finalUrl: URL;
      try {
        finalUrl = new URL(response.url);
      } catch {
        cancelResponseBodySafely(response);
        throw new PackHttpsRequiredError('Blocked response from invalid URL. Custom food packs require HTTPS.');
      }
      if (finalUrl.protocol !== 'https:') {
        cancelResponseBodySafely(response);
        throw new PackHttpsRequiredError(
          finalUrl.protocol === 'http:'
            ? 'Blocked insecure HTTP response. Custom food packs require HTTPS.'
            : `Blocked response from unsupported protocol: ${finalUrl.protocol} (HTTPS is required)`,
        );
      }
    }

    return response;
  }

  throw new Error('Too many redirects while loading food pack');
}

/**
 * Stream a verified HTTPS pack response body into `writeChunk` with optional chunk coalescing
 * (to minimize native bridge overhead) and throttled progress reporting.
 */
export async function streamPackResponseBody(
  response: Response,
  writeChunk: (chunk: Uint8Array) => Promise<void> | void,
  options: {
    signal?: AbortSignal | undefined;
    onProgress?: ((bytesWritten: number, totalBytes: number) => void) | undefined;
    coalesceBytes?: number | undefined;
  } = {},
): Promise<{ bytesWritten: number; totalBytes: number }> {
  const rawLength = response.headers?.get('content-length');
  const parsedLength = rawLength != null && rawLength.trim() !== '' ? Number(rawLength) : -1;
  const totalBytes = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : -1;

  if (!response.body) {
    if (options.signal?.aborted) {
      throw new Error('Download cancelled');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 0) {
      await writeChunk(bytes);
    }
    options.onProgress?.(bytes.byteLength, totalBytes > 0 ? totalBytes : bytes.byteLength);
    return { bytesWritten: bytes.byteLength, totalBytes };
  }

  const reader = response.body.getReader();
  const coalesceLimit = options.coalesceBytes ?? 0;
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let bytesWritten = 0;
  let lastProgressAt = 0;

  const flushBuffer = async () => {
    if (bufferedBytes === 0) return;
    let payload: Uint8Array;
    if (buffered.length === 1) {
      payload = buffered[0]!;
    } else {
      payload = new Uint8Array(bufferedBytes);
      let offset = 0;
      for (const part of buffered) {
        payload.set(part, offset);
        offset += part.byteLength;
      }
    }
    buffered = [];
    bufferedBytes = 0;
    await writeChunk(payload);
  };

  try {
    for (;;) {
      if (options.signal?.aborted) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel error so Download cancelled is preserved.
        }
        throw new Error('Download cancelled');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (coalesceLimit > 0) {
        buffered.push(value);
        bufferedBytes += value.byteLength;
        if (bufferedBytes >= coalesceLimit) {
          await flushBuffer();
        }
      } else {
        await writeChunk(value);
      }

      bytesWritten += value.byteLength;
      if (options.onProgress) {
        const now = Date.now();
        if (now - lastProgressAt >= PROGRESS_THROTTLE_MS || (totalBytes > 0 && bytesWritten >= totalBytes)) {
          lastProgressAt = now;
          options.onProgress(bytesWritten, totalBytes);
        }
      }
    }
    await flushBuffer();
    if (options.onProgress) {
      options.onProgress(bytesWritten, totalBytes > 0 ? totalBytes : bytesWritten);
    }
    return { bytesWritten, totalBytes };
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Never let stream cancellation failure mask the original error.
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release failures during teardown.
    }
  }
}

/**
 * Download an HTTPS pack into a local temp file with linked abort propagation and error-safe
 * teardown: if file create/open/write/digest fails after the response arrives, the underlying
 * transfer is aborted/cancelled, any open file handle is closed, and temp state is deleted
 * without masking the original error.
 */
export async function downloadHttpsPackToFile(
  url: string,
  options: {
    fetchImpl?: typeof globalThis.fetch | undefined;
    signal?: AbortSignal | undefined;
    onProgress?: ((bytesWritten: number, totalBytes: number) => void) | undefined;
    coalesceBytes?: number | undefined;
    createTempFile: () => PackTempFile;
    deleteTemp: () => Promise<void>;
  },
): Promise<RemotePackDownloadHandle> {
  const transferAbort = new AbortController();
  const onExternalAbort = () => {
    if (!transferAbort.signal.aborted) {
      transferAbort.abort(options.signal?.reason);
    }
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let response: Response | null = null;
  let fileHandle: PackTempFileHandle | null = null;
  let handleClosed = false;

  const cancelTransferSafely = async () => {
    if (!transferAbort.signal.aborted) {
      transferAbort.abort();
    }
    await cancelResponseBodyAsync(response);
  };

  const closeHandleSafely = async () => {
    if (!fileHandle || handleClosed) return;
    handleClosed = true;
    try {
      await fileHandle.close();
    } catch {
      // Never let close failure mask the original error.
    }
  };

  const deleteTempSafely = async () => {
    try {
      await options.deleteTemp();
    } catch {
      // Never let temp cleanup failure mask the original error.
    }
  };

  try {
    response = await fetchHttpsPackResource(url, {
      fetchImpl: options.fetchImpl,
      signal: transferAbort.signal,
    });
    if (!response.ok) {
      await cancelTransferSafely();
      throw new Error(`Food pack could not be loaded (HTTP ${response.status})`);
    }
    const tempFile = options.createTempFile();
    tempFile.create({ overwrite: true, intermediates: true });
    fileHandle = tempFile.openForWrite();
    const streamed = await streamPackResponseBody(
      response,
      chunk => fileHandle!.writeBytes(chunk),
      {
        signal: transferAbort.signal,
        onProgress: options.onProgress,
        coalesceBytes: options.coalesceBytes,
      },
    );
    handleClosed = true;
    await fileHandle.close();
    const sha256 = await tempFile.digestSha256();
    return {
      localPath: tempFile.uri,
      sizeBytes: typeof tempFile.size === 'number' ? tempFile.size : streamed.bytesWritten,
      sha256,
      cleanup: deleteTempSafely,
    };
  } catch (error) {
    await cancelTransferSafely();
    await closeHandleSafely();
    await deleteTempSafely();
    throw error;
  } finally {
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function fetchRemotePackCatalog(
  catalogUrl: string,
  options: { fetchImpl?: typeof globalThis.fetch | undefined; signal?: AbortSignal | undefined } = {},
): Promise<RemotePackCatalog> {
  const normalizedUrl = normalizeCatalogUrl(catalogUrl);
  const response = await fetchHttpsPackResource(normalizedUrl, {
    fetchImpl: options.fetchImpl,
    headers: { Accept: 'application/json' },
    signal: options.signal,
    urlKind: 'catalog',
  });
  if (!response.ok) {
    cancelResponseBodySafely(response);
    throw new Error(`Could not load pack catalog (HTTP ${response.status})`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Pack catalog response is not valid JSON');
  }
  return parseRemotePackCatalog(payload);
}

export function classifyRemotePackStatus(
  entry: Pick<RemotePackEntry, 'pack_id' | 'version'>,
  installedPacks: readonly (Pick<InstalledPack, 'pack_id' | 'meta'> & { mounted: boolean })[],
): RemotePackInstallStatus {
  const match = installedPacks.find(pack => pack.pack_id === entry.pack_id);
  if (!match) return 'not_installed';
  if (!match.mounted) return 'missing_file';
  return match.meta.version === entry.version ? 'installed' : 'update_available';
}

function catalogSearchText(value: string) {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/['’]/g, '');
}

export function filterRemotePacks(
  packs: readonly RemotePackEntry[],
  options: { query?: string; filter?: 'recommended' | 'all' | 'regional' | 'restaurants' } = {},
): RemotePackEntry[] {
  const filter = options.filter ?? 'recommended';
  const tokens = catalogSearchText(options.query ?? '').trim().split(/\s+/).filter(Boolean);
  // A country code such as IN or US also occurs inside many unrelated words.
  const code = tokens.length === 1 && /^[a-z]{2}$/.test(tokens[0]!) ? tokens[0] : undefined;
  const exact = code ? packs.filter(pack =>
    pack.region?.toLowerCase() === code || pack.tags.some(tag => tag.toLowerCase() === code)) : [];
  return (exact.length ? exact : packs).filter(pack => {
    if (!tokens.length && filter === 'recommended' && !pack.recommended) return false;
    if (filter === 'regional' && pack.kind !== 'regional') return false;
    if (filter === 'restaurants' && pack.kind !== 'branded' && !pack.tags.some(t => t.toLowerCase().includes('restaurant'))) return false;
    if (!tokens.length || exact.length) return true;
    const haystack = catalogSearchText([pack.name, pack.pack_id, pack.description ?? '', pack.region ?? '', pack.kind, ...pack.tags].join(' '));
    return tokens.every(token => haystack.includes(token));
  });
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes < 1024 * 1024;
  const size = bytes / (kb ? 1024 : 1024 * 1024);
  return `${size.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ${kb ? 'KB' : 'MB'}`;
}

/**
 * Shared mirror-failover, SHA-256 verification, and atomic commit pipeline.
 * Rejects corrupted downloads before SQLite ever opens them.
 */
export async function downloadVerifyAndInstallPack(
  entry: RemotePackEntry,
  catalogUrl: string,
  transport: RemotePackInstallerTransport,
  options: {
    priority?: number | undefined;
    signal?: AbortSignal | undefined;
    onProgress?: ((progress: PackDownloadProgress) => void) | undefined;
  } = {},
): Promise<PackMeta> {
  if (entry.schema_version !== 2) {
    throw new Error(`Unsupported remote pack schema version: ${entry.schema_version}`);
  }
  const urls = resolvePackDownloadUrls(entry, catalogUrl);
  const errors: string[] = [];
  let firstHttpsError: PackHttpsRequiredError | null = null;

  for (let index = 0; index < urls.length; index++) {
    if (options.signal?.aborted) {
      throw new Error('Download cancelled');
    }
    const url = urls[index]!;
    let handle: RemotePackDownloadHandle | null = null;
    try {
      options.onProgress?.({
        packId: entry.pack_id,
        phase: 'downloading',
        bytesWritten: 0,
        totalBytes: entry.size_bytes,
        mirrorIndex: index,
        mirrorCount: urls.length,
      });

      handle = await transport.downloadToTemp(url, {
        expectedBytes: entry.size_bytes,
        signal: options.signal,
        onProgress: (bytesWritten, totalBytes) => {
          options.onProgress?.({
            packId: entry.pack_id,
            phase: 'downloading',
            bytesWritten,
            totalBytes: totalBytes > 0 ? totalBytes : entry.size_bytes,
            mirrorIndex: index,
            mirrorCount: urls.length,
          });
        },
      });

      if (options.signal?.aborted) {
        throw new Error('Download cancelled');
      }

      options.onProgress?.({
        packId: entry.pack_id,
        phase: 'verifying',
        bytesWritten: handle.sizeBytes,
        totalBytes: entry.size_bytes,
        mirrorIndex: index,
        mirrorCount: urls.length,
      });

      if (handle.sizeBytes !== entry.size_bytes) {
        throw new Error(`Downloaded size mismatch (expected ${entry.size_bytes} bytes, got ${handle.sizeBytes})`);
      }
      if (handle.sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
        throw new Error('Downloaded pack failed SHA-256 integrity check');
      }

      options.onProgress?.({
        packId: entry.pack_id,
        phase: 'installing',
        bytesWritten: handle.sizeBytes,
        totalBytes: entry.size_bytes,
        mirrorIndex: index,
        mirrorCount: urls.length,
      });

      const meta = await transport.commitVerifiedPack(handle, entry, {
        priority: options.priority ?? entry.default_priority,
      });
      handle = null; // Ownership transferred to commitVerifiedPack.
      return meta;
    } catch (error) {
      if (handle) {
        await handle.cleanup().catch(() => {});
      }
      const message = error instanceof Error ? error.message : String(error);
      if (options.signal?.aborted) {
        throw new Error('Download cancelled');
      }
      if (isPackHttpsRequiredError(error) && !firstHttpsError) {
        firstHttpsError = error;
      }
      errors.push(`${url}: ${message}`);
    }
  }

  if (firstHttpsError) {
    throw new PackHttpsRequiredError(firstHttpsError.message);
  }
  throw new Error(`Could not download ${entry.name}: ${errors.join(' | ')}`);
}
