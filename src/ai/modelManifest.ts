import { z } from 'zod';
import bundledManifestJson from '../../assets/ai-models.v1.json';

export const AI_MODEL_MANIFEST_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_MODEL_AGE_DAYS = 60;
export const MAX_AI_MODEL_MANIFEST_BYTES = 64 * 1024;
const MAX_MANIFEST_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Default static AI model manifest URL hosted directly from the repository so
 * preferred defaults, tier hints, vision capability table, and release dates
 * can be updated without an app release.
 */
export const DEFAULT_AI_MODEL_MANIFEST_URL =
  'https://raw.githubusercontent.com/dubeyKartikay/OpenCalorieTracker/dev/assets/ai-models.v1.json';

export function isValidCalendarIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day
  );
}

const isoDateOnly = z.string().trim().refine(isValidCalendarIsoDate, 'Expected valid YYYY-MM-DD calendar date');
const nonEmpty = z.string().trim().min(1);

export const aiModelManifestSchema = z.object({
  schema_version: z.literal(AI_MODEL_MANIFEST_SCHEMA_VERSION),
  updated_at: nonEmpty.optional(),
  max_model_age_days: z.number().int().min(1).max(3650).default(DEFAULT_MAX_MODEL_AGE_DAYS),
  preferred_models: z.array(nonEmpty).default([]),
  preferred_tiers: z.array(nonEmpty).default([]),
  deprioritized_tiers: z.array(nonEmpty).default([]),
  hidden_models: z.array(nonEmpty).default([]),
  non_vision_models: z.array(nonEmpty).default([]),
  vision_models: z.array(nonEmpty).default([]),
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

function cancelBodySafely(response: Response | null | undefined): void {
  try {
    const promise = response?.body?.cancel?.();
    if (promise && typeof promise.catch === 'function') {
      void promise.catch(() => {});
    }
  } catch {
    // Ignore body cancellation errors.
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) return { aborted: true };
  let onAbort: (() => void) | undefined;
  try {
    const abortPromise = new Promise<{ aborted: true }>(resolve => {
      onAbort = () => resolve({ aborted: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const valuePromise = promise.then(value => ({ aborted: false as const, value }));
    return await Promise.race([valuePromise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function readBoundedManifestPayload(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<unknown> {
  const signal = controller.signal;
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      controller.abort();
      cancelBodySafely(response);
      return null;
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const readResult = await raceWithAbort(reader.read(), signal);
        if (readResult.aborted) {
          void reader.cancel().catch(() => {});
          return null;
        }
        const { done, value } = readResult.value;
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          controller.abort();
          void reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder().decode(combined);
      return JSON.parse(text);
    } catch {
      void reader.cancel().catch(() => {});
      return null;
    }
  }

  if (typeof response.text === 'function') {
    const textResult = await raceWithAbort(response.text(), signal);
    if (textResult.aborted) return null;
    const text = textResult.value;
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      controller.abort();
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  if (typeof response.json === 'function') {
    const jsonResult = await raceWithAbort(response.json(), signal);
    if (jsonResult.aborted) return null;
    try {
      const serialized = JSON.stringify(jsonResult.value);
      if (!serialized || new TextEncoder().encode(serialized).byteLength > maxBytes) {
        controller.abort();
        return null;
      }
      return jsonResult.value;
    } catch {
      return null;
    }
  }

  return null;
}

export interface FetchAIModelManifestOptions {
  fetch?: typeof globalThis.fetch | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Best-effort HTTPS-only fetch for the remote AI model manifest.
 * Enforces HTTPS across redirects, omits ambient credentials, caps payload size,
 * and races body reading against the timeout/abort signal so it can never stall callers.
 */
export async function fetchAIModelManifest(
  url = DEFAULT_AI_MODEL_MANIFEST_URL,
  options?: FetchAIModelManifestOptions,
): Promise<AIModelManifest | null> {
  const initialUrl = normalizeAIModelManifestUrl(url);
  if (!initialUrl) return null;

  const controller = new AbortController();
  const abort = () => controller.abort();
  options?.signal?.addEventListener('abort', abort, { once: true });
  if (options?.signal?.aborted) abort();
  const timer = setTimeout(abort, options?.timeoutMs ?? 5_000);
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const maxBytes = options?.maxBytes ?? MAX_AI_MODEL_MANIFEST_BYTES;

  try {
    let currentUrl = initialUrl;
    for (let redirects = 0; redirects <= MAX_MANIFEST_REDIRECTS; redirects += 1) {
      if (controller.signal.aborted) return null;
      const fetchResult = await raceWithAbort(
        fetchImpl(currentUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'omit',
          redirect: 'manual',
          signal: controller.signal,
        }),
        controller.signal,
      );
      if (fetchResult.aborted) return null;
      const response = fetchResult.value;

      if (response.url && !normalizeAIModelManifestUrl(response.url)) {
        cancelBodySafely(response);
        return null;
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers?.get?.('location');
        cancelBodySafely(response);
        if (!location || redirects >= MAX_MANIFEST_REDIRECTS) return null;
        let resolvedNext: string;
        try {
          resolvedNext = new URL(location, currentUrl).toString();
        } catch {
          return null;
        }
        const safeNext = normalizeAIModelManifestUrl(resolvedNext);
        if (!safeNext) return null;
        currentUrl = safeNext;
        continue;
      }

      if (!response.ok || controller.signal.aborted) {
        cancelBodySafely(response);
        return null;
      }

      const payload = await readBoundedManifestPayload(response, maxBytes, controller);
      if (payload === null || controller.signal.aborted) return null;
      return parseAIModelManifest(payload);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', abort);
  }
}
