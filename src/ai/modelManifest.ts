import { z } from 'zod';
import bundledManifestJson from '../../assets/ai-models.v1.json';

export const AI_MODEL_MANIFEST_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_MODEL_AGE_DAYS = 60;

/**
 * Default static AI model manifest URL hosted directly from the repository so
 * preferred defaults, tier hints, and release dates can be updated without an app release.
 */
export const DEFAULT_AI_MODEL_MANIFEST_URL =
  'https://raw.githubusercontent.com/dubeyKartikay/OpenCalorieTracker/dev/assets/ai-models.v1.json';

const isoDateOnly = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/);
const nonEmpty = z.string().trim().min(1);

export const aiModelManifestSchema = z.object({
  schema_version: z.literal(AI_MODEL_MANIFEST_SCHEMA_VERSION),
  updated_at: nonEmpty.optional(),
  max_model_age_days: z.number().int().min(1).max(3650).default(DEFAULT_MAX_MODEL_AGE_DAYS),
  preferred_models: z.array(nonEmpty).default([]),
  preferred_tiers: z.array(nonEmpty).default([]),
  deprioritized_tiers: z.array(nonEmpty).default([]),
  hidden_models: z.array(nonEmpty).default([]),
  model_release_dates: z.record(nonEmpty, isoDateOnly).default({}),
});

export type AIModelManifest = z.infer<typeof aiModelManifestSchema>;

export const BUNDLED_AI_MODEL_MANIFEST: AIModelManifest = aiModelManifestSchema.parse(bundledManifestJson);

export function parseAIModelManifest(payload: unknown): AIModelManifest | null {
  const parsed = aiModelManifestSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

export function normalizeAIModelManifestUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export interface FetchAIModelManifestOptions {
  fetch?: typeof globalThis.fetch | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Best-effort HTTPS fetch for the remote AI model manifest.
 * Returns null on any validation, network, or timeout failure so model loading never blocks on it.
 */
export async function fetchAIModelManifest(
  url = DEFAULT_AI_MODEL_MANIFEST_URL,
  options?: FetchAIModelManifestOptions,
): Promise<AIModelManifest | null> {
  const safeUrl = normalizeAIModelManifestUrl(url);
  if (!safeUrl) return null;

  const controller = new AbortController();
  const abort = () => controller.abort();
  options?.signal?.addEventListener('abort', abort, { once: true });
  if (options?.signal?.aborted) abort();
  const timer = setTimeout(abort, options?.timeoutMs ?? 5_000);
  const fetchImpl = options?.fetch ?? globalThis.fetch;

  try {
    if (controller.signal.aborted) return null;
    const response = await fetchImpl(safeUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok || controller.signal.aborted) return null;
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return null;
    }
    if (controller.signal.aborted) return null;
    return parseAIModelManifest(json);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', abort);
  }
}
