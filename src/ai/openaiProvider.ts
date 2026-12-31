import { z } from 'zod';
import { BUNDLED_AI_MODEL_MANIFEST, DEFAULT_MAX_MODEL_AGE_DAYS, isValidCalendarIsoDate, type AIModelManifest } from './modelManifest';
import { classifyProviderErrorCode, readResponsesSseStream } from './sse';
import { AIError, AI_MODEL_OPTIONS, DEFAULT_AI_MODEL, LEGACY_RETIRED_AI_MODELS, modelSupportsVision } from './types';
import type { AIAuthMode, AICompletionRequest, AIModelOption, AIProvider, AIResponseItem, AIToolRequest } from './types';

export const OPENAI_MODELS_ENDPOINT = 'https://api.openai.com/v1/models';

export interface OpenAIResponsesProviderOptions {
  authMode: AIAuthMode;
  /** Read from platform secure storage at request time. No persistence or logging here. */
  getAccessToken: (signal?: AbortSignal) => string | null | Promise<string | null>;
  /** Optional one-shot token refresh invoked when an OAuth access token is rejected with 401. */
  onAuthExpiredRetry?: ((signal?: AbortSignal) => Promise<string | null>) | undefined;
  /** Optional synchronous guard checked immediately before every outbound POST. */
  canSendRequest?: (() => boolean) | undefined;
  /** Optional signal aborted immediately when credentials change or user signs out. */
  authAbortSignal?: AbortSignal | undefined;
  /** Live models fetched from /v1/models so vision capability matches the account catalog. */
  knownModels?: readonly AIModelOption[] | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  timeoutMs?: number | undefined;
  /** Off until the Phase 0 route capability check has passed, including OAuth. */
  enableJsonFormat?: boolean | undefined;
}

const KNOWN_MODEL_LABELS = new Map(AI_MODEL_OPTIONS.map(option => [option.id, option.label]));
const KNOWN_MODEL_ORDER = new Map(AI_MODEL_OPTIONS.map((option, index) => [option.id, index]));
const API_KEY_ALLOWED_MODEL = /^(?:gpt-(?:6(?:\.\d+)?|5\.[1-9]|4\.1|4o)|o[34])(?:-[a-z0-9]+)*$/i;
const API_KEY_EXCLUDED_MODEL = /(?:-20\d{2}-\d{2}-\d{2}$)|(?:^|-)(?:audio|realtime|transcribe|tts|search|image|embedding|moderation|instruct|cyber|codex-spark|chat-latest|deep-research)(?:-|$)/i;

export function formatModelDisplayName(slug: string): string {
  const known = KNOWN_MODEL_LABELS.get(slug);
  if (known) return known;
  return slug
    .split('-')
    .map((part, index) => {
      const lower = part.toLowerCase();
      if (index === 0 && lower === 'gpt') return 'GPT';
      if (index === 0 && /^o\d/.test(lower)) return lower;
      if (lower === 'mini' || lower === 'nano') return lower;
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ')
    .replace(/^GPT (\d)/, 'GPT-$1');
}

const DAY_MS = 86_400_000;
const MIN_PLAUSIBLE_MODEL_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const MAX_FUTURE_CLOCK_SKEW_MS = 7 * DAY_MS;
const SLUG_DATE_PATTERN = /-(20\d{2}-\d{2}-\d{2})$/;

export interface ParseOpenAIModelCatalogOptions {
  manifest?: AIModelManifest | null | undefined;
  nowMs?: number | undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asVerbatimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim().length > 0 ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function hasExplicitTimestampCandidate(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function parseTimestampMs(value: unknown, nowMs: number): number | undefined {
  let ms: number | undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    ms = value > 1e12 ? value : Math.round(value * 1000);
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
      ms = numeric > 1e12 ? numeric : numeric * 1000;
    } else {
      const datePrefix = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(trimmed)?.[1];
      if (datePrefix) {
        if (!isValidCalendarIsoDate(datePrefix)) return undefined;
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
          ms = Date.parse(`${trimmed}T00:00:00Z`);
        } else {
          const parsed = Date.parse(trimmed);
          ms = Number.isFinite(parsed) ? parsed : undefined;
        }
      } else {
        const parsed = Date.parse(trimmed);
        ms = Number.isFinite(parsed) ? parsed : undefined;
      }
    }
  }
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  if (ms < MIN_PLAUSIBLE_MODEL_TIMESTAMP_MS || ms > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) return undefined;
  return ms;
}

interface ResolvedTimestamp {
  createdAtMs: number | undefined;
  invalidOnly: boolean;
}

function resolveModelCreatedAt(
  id: string,
  manifestReleaseDates: Map<string, number>,
  nowMs: number,
  ...rawCandidates: unknown[]
): ResolvedTimestamp {
  let sawInvalidExplicit = false;
  for (const candidate of rawCandidates) {
    if (!hasExplicitTimestampCandidate(candidate)) continue;
    const parsed = parseTimestampMs(candidate, nowMs);
    if (parsed !== undefined) return { createdAtMs: parsed, invalidOnly: false };
    sawInvalidExplicit = true;
  }
  const fromManifest = manifestReleaseDates.get(id.toLowerCase());
  if (fromManifest !== undefined) return { createdAtMs: fromManifest, invalidOnly: false };
  const slugDate = SLUG_DATE_PATTERN.exec(id)?.[1];
  if (slugDate) {
    const parsedSlug = parseTimestampMs(slugDate, nowMs);
    if (parsedSlug !== undefined) return { createdAtMs: parsedSlug, invalidOnly: false };
    sawInvalidExplicit = true;
  }
  return { createdAtMs: undefined, invalidOnly: sawInvalidExplicit };
}

interface FreshnessCandidate {
  option: AIModelOption;
  invalidTimestamp: boolean;
}

function filterFreshModels(
  candidates: FreshnessCandidate[],
  maxAgeDays: number,
  nowMs: number,
): AIModelOption[] {
  if (candidates.length === 0) return [];
  const maxAgeMs = maxAgeDays * DAY_MS;
  const cutoffMs = nowMs - maxAgeMs;
  const dated = candidates.filter(item => item.option.createdAtMs !== undefined);

  // Entries with malformed/implausible timestamps and no valid fallback cannot bypass freshness
  // when verified dated models exist.
  const isEligibleWhenDatedPresent = (item: FreshnessCandidate, minMs: number) =>
    item.option.createdAtMs !== undefined
      ? item.option.createdAtMs >= minMs
      : !item.invalidTimestamp;

  if (dated.length === 0) {
    const validUndated = candidates.filter(item => !item.invalidTimestamp);
    return (validUndated.length > 0 ? validUndated : candidates).map(item => item.option);
  }

  const hasFreshDated = dated.some(item => item.option.createdAtMs! >= cutoffMs);
  if (hasFreshDated) {
    return candidates
      .filter(item => isEligibleWhenDatedPresent(item, cutoffMs))
      .map(item => item.option);
  }

  // Safety fallback: when NO dated model qualifies under the cutoff window, preserve models
  // within one window of the newest dated release (plus genuinely undated entries) so an
  // undated model cannot suppress the newest verified releases.
  const newestMs = dated.reduce((max, item) => Math.max(max, item.option.createdAtMs!), 0);
  const fallbackCutoff = newestMs - maxAgeMs;
  return candidates
    .filter(item => isEligibleWhenDatedPresent(item, fallbackCutoff))
    .map(item => item.option);
}

/** Parses either ChatGPT OAuth (`{ models: [...] }`) or standard OpenAI API (`{ data: [...] }`) /v1/models payloads. */
export function parseOpenAIModelCatalog(
  payload: unknown,
  options?: ParseOpenAIModelCatalogOptions,
): AIModelOption[] {
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as Record<string, unknown>;
  const manifest = options?.manifest ?? BUNDLED_AI_MODEL_MANIFEST;
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeDays = manifest.max_model_age_days ?? DEFAULT_MAX_MODEL_AGE_DAYS;
  const hidden = new Set(manifest.hidden_models.map(id => id.toLowerCase()));
  const manifestVisionModels = new Set(manifest.vision_models.map(id => id.toLowerCase()));
  const manifestNonVisionModels = new Set(manifest.non_vision_models.map(id => id.toLowerCase()));
  const manifestReleaseDates = new Map<string, number>();
  for (const [slug, isoDate] of Object.entries(manifest.model_release_dates)) {
    const ms = parseTimestampMs(isoDate, nowMs);
    if (ms !== undefined) manifestReleaseDates.set(slug.toLowerCase(), ms);
  }
  const seen = new Set<string>();

  if (Array.isArray(record.models)) {
    const entries: { candidate: FreshnessCandidate; priority: number | undefined; index: number }[] = [];
    for (const [index, raw] of record.models.entries()) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const id = asTrimmedString(entry.slug) ?? asTrimmedString(entry.id);
      if (!id || seen.has(id) || LEGACY_RETIRED_AI_MODELS.has(id) || hidden.has(id.toLowerCase())) continue;
      if (asTrimmedString(entry.visibility) !== 'list') continue;
      if (entry.supported_in_api === false) continue;
      const inputModalities = asStringArray(entry.input_modalities);
      const supportsVision = inputModalities !== undefined
        ? inputModalities.some(modality => modality.toLowerCase() === 'image')
        : modelSupportsVision(id, undefined, manifest);
      if (!supportsVision) continue;
      seen.add(id);
      const displayName = asTrimmedString(entry.display_name);
      const description = asVerbatimNonEmptyString(entry.description);
      const priority = asFiniteNumber(entry.priority);
      const resolvedTs = resolveModelCreatedAt(
        id,
        manifestReleaseDates,
        nowMs,
        entry.created,
        entry.created_at,
        entry.release_date,
      );
      entries.push({
        candidate: {
          option: {
            id,
            label: displayName ?? formatModelDisplayName(id),
            ...(description !== undefined ? { description } : {}),
            supportsVision: true,
            ...(resolvedTs.createdAtMs !== undefined ? { createdAtMs: resolvedTs.createdAtMs } : {}),
          },
          invalidTimestamp: resolvedTs.invalidOnly,
        },
        priority,
        index,
      });
    }
    if (entries.some(entry => entry.priority !== undefined)) {
      entries.sort((a, b) => {
        if (a.priority !== undefined && b.priority !== undefined && a.priority !== b.priority) {
          return a.priority - b.priority;
        }
        if (a.priority !== undefined && b.priority === undefined) return -1;
        if (a.priority === undefined && b.priority !== undefined) return 1;
        return a.index - b.index;
      });
    }
    return filterFreshModels(entries.map(entry => entry.candidate), maxAgeDays, nowMs);
  }

  if (Array.isArray(record.data)) {
    const out: FreshnessCandidate[] = [];
    for (const raw of record.data) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const id = asTrimmedString(entry.id);
      if (!id) continue;
      const lowerId = id.toLowerCase();
      const verifiedByManifest = manifestVisionModels.has(lowerId);
      if (
        seen.has(id)
        || LEGACY_RETIRED_AI_MODELS.has(id)
        || hidden.has(lowerId)
        || manifestNonVisionModels.has(lowerId)
        || API_KEY_EXCLUDED_MODEL.test(id)
        || (!verifiedByManifest && !API_KEY_ALLOWED_MODEL.test(id))
      ) {
        continue;
      }
      if (!modelSupportsVision(id, undefined, manifest)) continue;
      seen.add(id);
      const description = asVerbatimNonEmptyString(entry.description);
      const resolvedTs = resolveModelCreatedAt(id, manifestReleaseDates, nowMs, entry.created);
      out.push({
        option: {
          id,
          label: formatModelDisplayName(id),
          ...(description !== undefined ? { description } : {}),
          supportsVision: true,
          ...(resolvedTs.createdAtMs !== undefined ? { createdAtMs: resolvedTs.createdAtMs } : {}),
        },
        invalidTimestamp: resolvedTs.invalidOnly,
      });
    }
    // Total-order comparator: dated models first (newest first), then known order, then alphabetical.
    out.sort((a, b) => {
      const aHasDate = a.option.createdAtMs !== undefined ? 1 : 0;
      const bHasDate = b.option.createdAtMs !== undefined ? 1 : 0;
      if (aHasDate !== bHasDate) return bHasDate - aHasDate;
      if (a.option.createdAtMs !== undefined && b.option.createdAtMs !== undefined && a.option.createdAtMs !== b.option.createdAtMs) {
        return b.option.createdAtMs - a.option.createdAtMs;
      }
      const rankA = KNOWN_MODEL_ORDER.get(a.option.id) ?? Number.POSITIVE_INFINITY;
      const rankB = KNOWN_MODEL_ORDER.get(b.option.id) ?? Number.POSITIVE_INFINITY;
      if (rankA !== rankB) return rankA - rankB;
      return a.option.id.localeCompare(b.option.id);
    });
    return filterFreshModels(out, maxAgeDays, nowMs);
  }

  return [];
}

export interface FetchOpenAIModelCatalogOptions {
  getAccessToken: (signal?: AbortSignal) => string | null | Promise<string | null>;
  onAuthExpiredRetry?: ((signal?: AbortSignal) => Promise<string | null>) | undefined;
  canSendRequest?: (() => boolean) | undefined;
  authAbortSignal?: AbortSignal | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  manifest?: AIModelManifest | Promise<AIModelManifest | null> | null | undefined;
  nowMs?: number | undefined;
}

async function readJsonErrorPayload(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return null;
  const read = typeof response.json === 'function'
    ? () => response.json()
    : typeof response.text === 'function'
      ? async () => JSON.parse(await response.text())
      : null;
  if (!read) return null;
  let onAbort: (() => void) | undefined;
  try {
    const readPromise = Promise.resolve().then(read).catch(() => null);
    const aborted = new Promise<null>(resolve => {
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([readPromise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function classifyHttpError(
  response: Response,
  assertCanSend: () => void,
  signal: AbortSignal,
): Promise<AIError> {
  if (response.status === 401) return new AIError('auth_expired');
  if (response.status === 403) {
    const payload = await readJsonErrorPayload(response, signal);
    assertCanSend();
    if (signal.aborted) throw new AIError('timeout');
    return new AIError(classifyProviderErrorCode(payload) ?? 'auth_expired');
  }
  if (response.status === 429) return new AIError('quota_exhausted');
  return new AIError('network');
}

export async function fetchOpenAIModelCatalog(options: FetchOpenAIModelCatalogOptions): Promise<AIModelOption[]> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const authSignal = options.authAbortSignal;
  const assertCanSend = () => {
    if (authSignal?.aborted || (options.canSendRequest && !options.canSendRequest())) {
      throw new AIError('not_connected');
    }
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  authSignal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted || authSignal?.aborted) abort();
  const timer = setTimeout(abort, options.timeoutMs ?? 12_000);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const send = (token: string) =>
    fetchImpl(OPENAI_MODELS_ENDPOINT, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
  try {
    assertCanSend();
    if (controller.signal.aborted) throw new AIError('timeout');
    const token = await options.getAccessToken(controller.signal);
    assertCanSend();
    if (!token) throw new AIError('not_connected');
    let response = await send(token);
    if (response.status === 401 && options.onAuthExpiredRetry) {
      assertCanSend();
      const refreshed = await options.onAuthExpiredRetry(controller.signal);
      assertCanSend();
      if (refreshed) response = await send(refreshed);
    }
    if (!response.ok) throw await classifyHttpError(response, assertCanSend, controller.signal);
    assertCanSend();
    if (controller.signal.aborted) throw new AIError('timeout');
    let json: unknown;
    let onJsonAbort: (() => void) | undefined;
    try {
      const jsonPromise = Promise.resolve().then(() => response.json());
      const abortedPromise = new Promise<never>((_resolve, reject) => {
        if (controller.signal.aborted) {
          reject(new AIError('timeout'));
          return;
        }
        onJsonAbort = () => reject(new AIError('timeout'));
        controller.signal.addEventListener('abort', onJsonAbort, { once: true });
      });
      json = await Promise.race([jsonPromise, abortedPromise]);
    } catch (error) {
      if (error instanceof AIError) throw error;
      if (controller.signal.aborted) throw new AIError('timeout');
      throw new AIError('malformed_output');
    } finally {
      if (onJsonAbort) controller.signal.removeEventListener('abort', onJsonAbort);
    }
    assertCanSend();
    if (controller.signal.aborted) throw new AIError('timeout');
    let resolvedManifest: AIModelManifest | null = null;
    if (options.manifest) {
      let onManifestAbort: (() => void) | undefined;
      try {
        resolvedManifest = await Promise.race([
          Promise.resolve(options.manifest).catch(() => null),
          new Promise<null>(resolve => {
            if (controller.signal.aborted) {
              resolve(null);
              return;
            }
            onManifestAbort = () => resolve(null);
            controller.signal.addEventListener('abort', onManifestAbort, { once: true });
          }),
        ]);
      } finally {
        if (onManifestAbort) controller.signal.removeEventListener('abort', onManifestAbort);
      }
    }
    assertCanSend();
    if (controller.signal.aborted) throw new AIError('timeout');
    return parseOpenAIModelCatalog(json, { manifest: resolvedManifest, nowMs: options.nowMs });
  } catch (error) {
    if (authSignal?.aborted || (options.canSendRequest && !options.canSendRequest())) throw new AIError('not_connected');
    if (error instanceof AIError) throw error;
    if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw new AIError('timeout');
    throw new AIError('network');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    authSignal?.removeEventListener('abort', abort);
  }
}

export function validateImageDataUrl(image: string): void {
  if (!/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) throw new AIError('unsupported_media');
}

/** Direct device-to-OpenAI, stateless Responses requests for either explicit billing route. */
export class OpenAIResponsesProvider implements AIProvider {
  constructor(private readonly options: OpenAIResponsesProviderOptions) {
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new RangeError('AI timeout must be positive');
    }
  }

  private async sendRequest(
    token: string,
    bodyJson: string,
    signal: AbortSignal,
  ): Promise<Response> {
    return (this.options.fetch ?? globalThis.fetch)('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: bodyJson,
      signal,
    });
  }

  async completeJson(request: AICompletionRequest): Promise<unknown> {
    const { text } = await this.complete(request);
    try { return z.record(z.string(), z.unknown()).parse(JSON.parse(text)); }
    catch { throw new AIError('malformed_output'); }
  }

  async completeWithTools(request: AIToolRequest): Promise<AIResponseItem[]> {
    const { items } = await this.complete(request, request);
    if (!items.length) throw new AIError('malformed_output');
    return items;
  }

  private async complete(request: AICompletionRequest, toolRequest?: AIToolRequest) {
    if (this.options.authMode === 'disconnected') throw new AIError('not_connected');
    const model = request.model ?? DEFAULT_AI_MODEL;
    if (request.imageDataUrl !== undefined) {
      validateImageDataUrl(request.imageDataUrl);
      if (!modelSupportsVision(model, this.options.knownModels)) throw new AIError('unsupported_media');
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    const authSignal = this.options.authAbortSignal;
    const assertCanSend = () => {
      if (authSignal?.aborted || (this.options.canSendRequest && !this.options.canSendRequest())) {
        throw new AIError('not_connected');
      }
    };
    request.signal?.addEventListener('abort', abort, { once: true });
    authSignal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted || authSignal?.aborted) abort();
    const timer = setTimeout(abort, this.options.timeoutMs ?? 30_000);
    try {
      assertCanSend();
      if (controller.signal.aborted) throw new AIError('timeout');
      const token = await this.options.getAccessToken(controller.signal);
      assertCanSend();
      if (!token) throw new AIError('not_connected');
      const content: Record<string, string>[] = [{ type: 'input_text', text: request.userText }];
      if (request.imageDataUrl !== undefined) content.push({ type: 'input_image', image_url: request.imageDataUrl });
      const bodyJson = JSON.stringify({
        model,
        instructions: toolRequest ? request.instructions : `${request.instructions}\nReturn one JSON object only. No Markdown, prose, or code fences.`,
        input: [{ role: 'user', content }, ...(toolRequest?.history ?? [])],
        store: false,
        stream: true,
        ...(toolRequest ? {
          tools: this.options.authMode === 'chatgpt_oauth'
            ? [{ type: 'namespace', name: 'meal_draft', description: 'Search foods and prepare the current meal draft.', tools: toolRequest.tools }]
            : toolRequest.tools,
          tool_choice: 'required',
          parallel_tool_calls: false,
          include: ['reasoning.encrypted_content'],
        } : this.options.enableJsonFormat ? { text: { format: { type: 'json_object' } } } : {}),
      });

      assertCanSend();
      let response = await this.sendRequest(token, bodyJson, controller.signal);
      if (response.status === 401 && this.options.onAuthExpiredRetry) {
        assertCanSend();
        const refreshed = await this.options.onAuthExpiredRetry(controller.signal);
        assertCanSend();
        if (refreshed) {
          response = await this.sendRequest(refreshed, bodyJson, controller.signal);
        }
      }
      if (!response.ok) throw await classifyHttpError(response, assertCanSend, controller.signal);

      // Prefer streaming ReadableStream (expo/fetch, Node, Web); fall back cleanly to text() on runtimes without response.body.
      const sseSource = response.body ?? await response.text();
      if (!sseSource) throw new AIError('malformed_output');
      const result = await readResponsesSseStream(sseSource);
      assertCanSend();
      return result;
    } catch (error) {
      if (authSignal?.aborted || (this.options.canSendRequest && !this.options.canSendRequest())) throw new AIError('not_connected');
      if (error instanceof AIError) throw error;
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw new AIError('timeout');
      throw new AIError('network');
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abort);
      authSignal?.removeEventListener('abort', abort);
    }
  }
}
