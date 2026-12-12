import { z } from 'zod';
import type { PackMeta } from '../domain';
import type { InstalledPack } from '../storage';

export const REMOTE_PACK_CATALOG_SCHEMA_VERSION = 1;

/**
 * Default static catalog URL. Uses a dedicated fixed GitHub release tag (`packs-v1`) today
 * so pre-releases and future app binary releases never break `/releases/latest` resolution.
 * Any static HTTPS/HTTP host (Cloudflare R2, S3, GitHub Pages, Nginx, Tailscale LAN) serving
 * the same JSON schema works identically without app code changes.
 */
export const DEFAULT_PACK_CATALOG_URL =
  'https://github.com/dubeyKartikay/OpenCalorieTracker/releases/download/packs-v1/packs-catalog.v1.json';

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
   * Relative paths (resolved against the catalog JSON URL) or absolute http(s) URLs.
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

/** Validate and normalize a user- or build-configured catalog URL (http/https only). */
export function normalizeCatalogUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Catalog URL cannot be empty');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid http:// or https:// pack catalog URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported catalog URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

/**
 * Resolve every entry URL against the manifest URL so static folders can move freely
 * between GitHub Releases, Cloudflare R2, S3, GitHub Pages, or self-hosted servers.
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
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`Unsupported pack download protocol in catalog: ${url.protocol}`);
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

export async function fetchRemotePackCatalog(
  catalogUrl: string,
  options: { fetchImpl?: typeof globalThis.fetch | undefined; signal?: AbortSignal | undefined } = {},
): Promise<RemotePackCatalog> {
  const normalizedUrl = normalizeCatalogUrl(catalogUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (!fetchFn) throw new Error('Network fetch is unavailable in this environment');
  const response = await fetchFn(normalizedUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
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
      errors.push(`${url}: ${message}`);
    }
  }

  throw new Error(`Could not download ${entry.name}: ${errors.join(' | ')}`);
}
