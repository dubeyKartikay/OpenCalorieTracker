import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FoodSourceRegistry } from '../../catalog';
import type { SearchCandidate } from '../../catalog';
import { calculateNutrition, generateId } from '../../domain';
import { exportBundle, LibraryRepo } from '../../storage';
import { food, resources } from '../../storage/__tests__/fixtures';
import { AIError, AI_MODEL_OPTIONS, applyClarifyingAnswer, buildAuthorizationUrl, BUNDLED_AI_MODEL_MANIFEST, captureMealDraft, clearOAuthJwksCache, DEFAULT_AGENT_NAME_HINT,
  DEFAULT_AI_MODEL, DEFAULT_AI_MODEL_MANIFEST_URL, exchangeAuthorizationCode, extractNutritionLabel, fetchAIModelManifest, fetchOpenAIModelCatalog, generatePkcePair, hasRequiredOAuthScope, looksLikeMultiFoodCapture, loopbackRedirectUri,
  mealExtractionSchema, modelSupportsVision, normalizeAIModelManifestUrl, OPENAI_API_RESOURCE, OPENAI_AUTHORIZE_ENDPOINT, OPENAI_DYNAMIC_CLIENT_ID, OPENAI_ISSUER, OPENAI_MODELS_ENDPOINT, OPENAI_REQUIRED_PLAN_SCOPE, OPENAI_REVOKE_ENDPOINT,
  OPENAI_TOKEN_ENDPOINT, OpenAIResponsesProvider, parseAIModelManifest, parseOpenAIModelCatalog, parseResponsesSseStream, pickPreferredAIModel, promptMentionsMeal, refreshAccessToken, resolveTargetMeal, reviseMealDraft, revokeOAuthToken,
  unavailableLoopbackAuthPort, verifyOAuthIdToken } from '..';
import type { AIAuthMode, AIModelManifest, AIProvider, ExtractedMealItem, MealExtraction } from '..';

const scope = resources();
const image = 'data:image/png;base64,aGVsbG8=';
const fallback = { kcal: 200, protein_g: 5, carbs_g: 20, fat_g: 9, fiber_g: null };
const item = (overrides: Partial<ExtractedMealItem> = {}): ExtractedMealItem => ({
  query: 'roti', display_name: 'Roti', prep_state: 'cooked', amount: 2, unit: 'roti', portion_certainty: 'stated',
  estimated_fallback_per_100g: fallback, ...overrides,
});
const extraction = (items = [item()], clarifying_questions: MealExtraction['clarifying_questions'] = []): MealExtraction => ({ items, clarifying_questions });
const fatQuestion: MealExtraction['clarifying_questions'][number] = {
  id: 'fat', topic: 'cooking_fat', label: 'Fat', options: [
    { id: 'ghee', label: 'Ghee', effect: { kind: 'add_food', query: 'ghee', amount: 1, unit: 'tsp' } },
    { id: 'none', label: 'None', effect: { kind: 'none' } },
  ],
};
function provider(...values: unknown[]) {
  const completeJson = vi.fn<AIProvider['completeJson']>();
  for (const value of values) completeJson.mockResolvedValueOnce(value);
  return { completeJson };
}
function event(type: string, value: Record<string, unknown>): string { return `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`; }
function final(text: string): string {
  return event('response.completed', { response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] } });
}
function responseJson(value: unknown): Response { return new Response(final(JSON.stringify(value)), { headers: { 'Content-Type': 'text/event-stream' } }); }
async function* fragment(text: string, width = 1) {
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += width) yield bytes.slice(i, i + width);
}
async function setup() {
  const user = await scope.user();
  const catalog = new FoodSourceRegistry(user);
  await catalog.mountPack('usda-fdc-starter', scope.open(resolve('assets/packs/usda-fdc-starter.octpack.sqlite'), true));
  await catalog.mountPack('custom-home-pack', scope.open(resolve('assets/packs/custom-home-pack.octpack.sqlite'), true), 50);
  return { user, catalog };
}
async function changes(db: Awaited<ReturnType<typeof setup>>['user']) {
  return (await db.getFirstAsync<{ count: number }>('SELECT total_changes() AS count'))!.count;
}

describe('Responses SSE framing', () => {
  it('accumulates deltas through arbitrary byte, UTF-8, CRLF and frame splits', async () => {
    const text = `: heartbeat\r\n\r\n${event('response.output_text.delta', { delta: '{"name":' })}${event('response.output_text.delta', { delta: '"café"}' })}data: [DONE]\n\n`;
    for (const width of [1, 2, 3, 7, 31]) expect(await parseResponsesSseStream(fragment(text.replace(/(?<!\r)\n/g, '\r\n'), width))).toBe('{"name":"café"}');
  });
  it('accepts data-only event types and a final frame without a newline', async () => {
    expect(await parseResponsesSseStream('data: {"type":"response.completed","response":{"status":"completed","output_text":"{}"}}')).toBe('{}');
  });
  it('joins multiline data and ignores unrelated event fields', async () => {
    expect(await parseResponsesSseStream('id: 1\nretry: 10\nevent: response.completed\ndata: {"response":\ndata: {"status":"completed","output_text":"{}"}}\n\n')).toBe('{}');
  });
  it('rejects a truncated stream that ends after a delta without a terminal event', async () => {
    await expect(parseResponsesSseStream('data: {"type":"response.output_text.delta","delta":"{\\"ok\\":true}"}\n\n')).rejects.toMatchObject({ code: 'network' });
  });
  it('extracts final content and avoids duplicating earlier deltas', async () => {
    const text = event('response.output_text.delta', { delta: '{"x":' }) + final('{"x":1}') + 'data: [DONE]\n\n';
    expect(await parseResponsesSseStream(text)).toBe('{"x":1}');
    expect(await parseResponsesSseStream(final('{"x":1}'))).toBe('{"x":1}');
    expect(await parseResponsesSseStream(event('response.completed', { response: { output_text: '{}' } }))).toBe('{}');
  });
  it('stops at DONE and cancels an unfinished stream', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(event('response.output_text.delta', { delta: '{}' }) + 'data: [DONE]\n\n' + event('error', { code: 'bad' })));
    }, cancel });
    expect(await parseResponsesSseStream(stream)).toBe('{}');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each(['response.refusal.delta', 'response.refusal.done'])('throws a typed refusal for %s', async type => {
    await expect(parseResponsesSseStream(event(type, { delta: 'private refusal content' }))).rejects.toMatchObject({ name: 'AIError', code: 'refusal' });
  });
  it('detects refusal in final output', async () => {
    await expect(parseResponsesSseStream(event('response.completed', { response: { output: [{ content: [{ type: 'refusal', refusal: 'private' }] }] } }))).rejects.toMatchObject({ code: 'refusal' });
  });
  it.each([
    ['response.failed', { response: { error: { code: 'insufficient_quota' } } }, 'quota_exhausted'],
    ['response.failed', { response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }, 'quota_exhausted'],
    ['response.failed', { response: { error: { code: 'subscription_sharing_user_not_eligible', message: 'secret plan detail' } } }, 'plan_ineligible'],
    ['error', { error: { code: 'subscription_sharing_invalid_user' } }, 'auth_expired'],
    ['error', { error: { code: 'subscription_sharing_usage_unavailable' } }, 'network'],
    ['error', { code: 'invalid_api_key' }, 'auth_expired'],
    ['error', { error: { code: 'request_timeout' } }, 'timeout'],
    ['error', { code: 'server_error', message: 'secret provider diagnostics' }, 'network'],
    ['response.incomplete', {}, 'malformed_output'],
  ])('maps %s errors without raw provider text', async (type, payload, code) => {
    const promise = parseResponsesSseStream(event(type, payload));
    await expect(promise).rejects.toMatchObject({ name: 'AIError', code });
    await expect(promise).rejects.not.toThrow(/secret/i);
  });
  it.each(['data: nonsense\n\n', 'data: [DONE]\n\n', ': heartbeat\n\n'])('rejects unusable output', async text => {
    await expect(parseResponsesSseStream(text)).rejects.toMatchObject({ code: 'malformed_output' });
  });
});

describe('direct OpenAI Responses provider', () => {
  it.each(['chatgpt_oauth', 'api_key'] as const)('obeys the stateless constrained payload for %s', async authMode => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(responseJson({ ok: true }));
    const ai = new OpenAIResponsesProvider({ authMode, getAccessToken: () => 'test-secret', fetch });
    expect(await ai.completeJson({ instructions: 'Extract a meal.', userText: 'Current meal only', imageDataUrl: image })).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, request] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(request?.method).toBe('POST');
    const body = JSON.parse(request!.body as string);
    expect(body).toMatchObject({ model: DEFAULT_AI_MODEL, store: false, stream: true, instructions: expect.stringContaining('Extract a meal.'), input: [{ role: 'user', content: [{ type: 'input_text', text: 'Current meal only' }, { type: 'input_image', image_url: image }] }] });
    for (const key of ['temperature', 'top_p', 'max_output_tokens', 'max_tool_calls', 'metadata', 'user', 'truncation', 'previous_response_id', 'text']) expect(body).not.toHaveProperty(key);
    expect(body.input.some((entry: { role: string }) => entry.role === 'system')).toBe(false);
    expect(JSON.stringify(body)).not.toContain('test-secret');
  });
  it('adds text.format only after explicit capability opt-in', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(responseJson({}));
    await new OpenAIResponsesProvider({ authMode: 'chatgpt_oauth', getAccessToken: () => 'token', fetch, enableJsonFormat: true }).completeJson({ instructions: 'JSON', userText: 'roti' });
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).text).toEqual({ format: { type: 'json_object' } });
  });
  it.each([[401, 'auth_expired'], [403, 'auth_expired'], [429, 'quota_exhausted'], [500, 'network'], [503, 'network']])('maps HTTP %s cleanly', async (status, code) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response('secret raw body', { status: status as number }));
    const ai = new OpenAIResponsesProvider({ authMode: 'api_key', getAccessToken: () => 'token', fetch });
    const promise = ai.completeJson({ instructions: 'JSON', userText: 'roti' });
    await expect(promise).rejects.toMatchObject({ name: 'AIError', code });
    await expect(promise).rejects.not.toThrow('secret raw body');
  });
  it('maps ChatGPT plan eligibility 403 errors to plan_ineligible without suggesting reconnect or refreshing tokens', async () => {
    const eligibilityPayload = JSON.stringify({
      error: {
        code: 'subscription_sharing_user_not_eligible',
        type: 'invalid_request_error',
        message: 'secret org eligibility diagnostic',
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(eligibilityPayload, { status: 403 }))
      .mockResolvedValueOnce(Response.json(JSON.parse(eligibilityPayload), { status: 403 }));
    const onAuthExpiredRetry = vi.fn(async () => 'should-not-refresh');
    const ai = new OpenAIResponsesProvider({
      authMode: 'chatgpt_oauth',
      getAccessToken: () => 'oauth-token',
      onAuthExpiredRetry,
      fetch,
    });

    const jsonErr: unknown = await ai.completeJson({ instructions: 'Extract meal JSON', userText: '2 eggs' }).catch(error => error);
    expect(jsonErr).toBeInstanceOf(AIError);
    if (!(jsonErr instanceof AIError)) throw new Error('Expected AIError');
    expect(jsonErr).toMatchObject({ name: 'AIError', code: 'plan_ineligible' });
    expect(jsonErr.message).toMatch(/ChatGPT plan or workspace/i);
    expect(jsonErr.message).toMatch(/manual entry/i);
    expect(jsonErr.message).not.toMatch(/reconnect|renew/i);
    expect(jsonErr.message).not.toContain('secret org eligibility diagnostic');
    expect(onAuthExpiredRetry).not.toHaveBeenCalled();

    const toolErr = await ai.completeWithTools({
      instructions: 'Draft meal',
      userText: '2 eggs',
      tools: [],
      history: [],
    }).catch(error => error);
    expect(toolErr).toBeInstanceOf(AIError);
    expect(toolErr).toMatchObject({ name: 'AIError', code: 'plan_ineligible' });
    expect(onAuthExpiredRetry).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('keeps 401 token recovery separate and maps post-refresh 403 eligibility errors accurately', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'subscription_sharing_invalid_user' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'subscription_sharing_invalid_user' } }, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'subscription_sharing_user_not_eligible' } }, { status: 403 }));
    const onAuthExpiredRetry = vi.fn(async () => 'fresh-oauth-token');
    const ai = new OpenAIResponsesProvider({
      authMode: 'chatgpt_oauth',
      getAccessToken: () => 'stale-oauth-token',
      onAuthExpiredRetry,
      fetch,
    });

    await expect(ai.completeJson({ instructions: 'JSON', userText: 'oats' })).rejects.toMatchObject({ code: 'auth_expired' });
    expect(onAuthExpiredRetry).toHaveBeenCalledTimes(1);

    await expect(ai.completeJson({ instructions: 'JSON', userText: 'oats' })).rejects.toMatchObject({ code: 'plan_ineligible' });
    expect(onAuthExpiredRetry).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it('maps OpenAI structured SIWC 429 and 503 responses to quota_exhausted and network', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'subscription_sharing_usage_unavailable' } }, { status: 503 }));
    const ai = new OpenAIResponsesProvider({ authMode: 'chatgpt_oauth', getAccessToken: () => 'oauth-token', fetch });
    await expect(ai.completeJson({ instructions: 'JSON', userText: 'oats' })).rejects.toMatchObject({ code: 'quota_exhausted' });
    await expect(ai.completeJson({ instructions: 'JSON', userText: 'oats' })).rejects.toMatchObject({ code: 'network' });
  });
  it.each([['disconnected', 'token'], ['api_key', null]] as [AIAuthMode, string | null][])('fails before fetch when not connected', async (authMode, token) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(new OpenAIResponsesProvider({ authMode, getAccessToken: () => token, fetch }).completeJson({ instructions: '', userText: '' })).rejects.toMatchObject({ code: 'not_connected' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([new Error('secret network stack'), new DOMException('secret abort', 'AbortError')])('sanitizes fetch exceptions', async error => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(error);
    await expect(new OpenAIResponsesProvider({ authMode: 'api_key', getAccessToken: () => 'token', fetch }).completeJson({ instructions: '', userText: '' })).rejects.toMatchObject({ code: error.name === 'AbortError' ? 'timeout' : 'network' });
  });
  it('times out a request and streaming body, and honors pre-aborted callers', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => new Response(new ReadableStream({ start(controller) {
      init!.signal!.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true });
    } })));
    const ai = new OpenAIResponsesProvider({ authMode: 'api_key', getAccessToken: () => 'token', fetch, timeoutMs: 5 });
    await expect(ai.completeJson({ instructions: '', userText: '' })).rejects.toMatchObject({ code: 'timeout' });
    const abort = new AbortController(); abort.abort();
    await expect(ai.completeJson({ instructions: '', userText: '', signal: abort.signal })).rejects.toMatchObject({ code: 'timeout' });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it.each(['not JSON', '[]', 'null'])('rejects malformed or non-object JSON', async text => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(final(text)));
    await expect(new OpenAIResponsesProvider({ authMode: 'api_key', getAccessToken: () => 'token', fetch }).completeJson({ instructions: '', userText: '' })).rejects.toMatchObject({ code: 'malformed_output' });
  });
  it('rejects unsupported media or vision models without making a request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const ai = new OpenAIResponsesProvider({ authMode: 'api_key', getAccessToken: () => 'token', fetch });
    for (const request of [{ imageDataUrl: 'https://example.com/image.jpg' }, { imageDataUrl: image, model: 'text-only-model' }]) {
      await expect(ai.completeJson({ instructions: '', userText: '', ...request })).rejects.toMatchObject({ code: 'unsupported_media' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('tool-driven meal drafts', () => {
  it('limits online searches to three distinct eligible local queries and still permits an estimate', async () => {
    const queries = ['Brand cake', 'Brand  CAKE', 'Brand wafer', 'Brand bar', 'Brand roll', 'user@example.com'];
    const searchOff = vi.fn(async (_query: string) => []);
    const completeWithTools = vi.fn<NonNullable<AIProvider['completeWithTools']>>();
    const call = (name: string, args: unknown) => [{ type: 'function_call', name, call_id: generateId(), arguments: JSON.stringify(args) }];
    completeWithTools.mockResolvedValueOnce(call('search_foods', { queries: queries.map(query => ({ query })) }));
    for (let index = 1; index <= 5; index++) {
      completeWithTools.mockResolvedValueOnce(call('search_open_food_facts', { query_ref: `query_${index}` }));
    }
    completeWithTools
      .mockResolvedValueOnce(call('set_draft', {
        items: [{ ...item({ query: 'Brand cake', display_name: 'Brand cake', amount: 50, unit: 'g' }), candidate_ref: null, food_form: 'other' }],
        clarification_needs: [],
      }))
      .mockResolvedValueOnce(call('finalize_draft', { reviewed_revision: 1, clarifying_questions: [] }));
    const draft = await captureMealDraft({
      provider: { ...provider(), completeWithTools }, meal: 'Snack', text: '50 g Brand cake',
      catalog: { search: async () => ({ yours: [], database: [] }) }, searchOff,
    });
    const local = JSON.parse(String(completeWithTools.mock.calls[1]![0].history[1]?.output));
    expect(local.results.at(-1)).not.toHaveProperty('query_ref');
    expect(searchOff.mock.calls.map(([query]) => query)).toEqual(['Brand cake', 'Brand wafer', 'Brand bar']);
    expect(draft.items[0]?.provenance_kind).toBe('ai_estimate');
  });

  it.each(['api_key', 'chatgpt_oauth'] as const)('rejects the shake-to-powder substitution and publishes only the reviewed revision using %s', async authMode => {
    const candidate = (record: ReturnType<typeof food>): SearchCandidate => ({
      food: record, sourceLabel: 'Fixture catalog', bucket: 'database', packPriority: 0,
      matchTier: 0, prepStateMatch: true, withinPackRank: 0, matchedAlias: null,
    });
    const whiteBread = food({ id: 'white', name: 'White bread', units: [{ label: 'slice', grams: 28, ml: null }] });
    const sourdough = food({ id: 'sourdough', name: 'Bread, sourdough' });
    const powder = food({ id: 'whey', name: 'Whey protein powder, unflavoured', serving_g: 30, nutrients: { ...whiteBread.nutrients, kcal: 396 } });
    const search = vi.fn(async (query: string) => ({
      yours: [],
      database: (query === 'white bread' ? [sourdough, whiteBread] : query === 'protein shake' ? [powder] : []).map(candidate),
    }));
    const bread = { ...item({ query: 'white bread', display_name: 'White bread', unit: 'slice' }), candidate_ref: 'food_2', food_form: 'other' };
    const omelette = {
      ...item({ query: 'omelette', display_name: 'Plain omelette', amount: 120, unit: 'g', portion_certainty: 'estimated', estimate_range: { min_g: 90, max_g: 160 } }),
      candidate_ref: null, food_form: 'other',
    };
    const shake = {
      ...item({ query: 'protein shake', display_name: 'Prepared protein shake', prep_state: 'prepared', portion_certainty: 'estimated', estimated_fallback_per_100g: null }),
      candidate_ref: null, food_form: 'prepared_drink', amount: 300, unit: 'ml',
      estimated_fallback_per_100ml: { kcal: 60, protein_g: 8, carbs_g: 4, fat_g: 1, fiber_g: null },
      assumption_note: 'Assumes a single prepared shake.',
    };
    const shakeBase = { id: 'base', topic: 'ingredient', label: 'What was the shake mixed with?' };
    const eggCount = { id: 'eggs', topic: 'portion', label: 'How many eggs were in the omelette?' };
    const shakeChoices = {
      id: shakeBase.id,
      options: [{ id: 'water', label: 'Water', effect: { kind: 'none' } }, {
        id: 'milk', label: 'Milk', effect: {
          kind: 'replace_item', targetItemIndex: 2, display_name: 'Protein shake with milk',
          estimated_fallback_per_100ml: { kcal: 80, protein_g: 9, carbs_g: 5, fat_g: 2, fiber_g: null },
          assumption_note: 'Assumes one scoop of whey.',
        },
      }],
    };
    const eggChoices = {
      id: eggCount.id,
      options: [{ id: 'two', label: '2 eggs', effect: { kind: 'none' } }, {
        id: 'three', label: '3 eggs', effect: {
          kind: 'replace_item', targetItemIndex: 1, display_name: '3-egg omelette', amount: 180, unit: 'g',
          estimated_fallback_per_100g: fallback,
        },
      }],
    };
    const clarification_needs = [shakeBase, eggCount];
    const steps = [
      ['search_foods', { queries: [{ query: 'white bread' }, { query: 'omelette' }, { query: 'protein shake' }] }],
      ['set_draft', { items: [bread, omelette, { ...shake, amount: 400, unit: 'g', candidate_ref: 'food_3' }], clarification_needs }],
      ['search_foods', { queries: [{ query: 'ready-to-drink protein shake', prep_state: 'prepared' }] }],
      ['set_draft', { items: [bread, omelette, { ...shake, amount: 400 }], clarification_needs }],
      ['set_draft', { items: [bread, omelette, shake], clarification_needs }],
      ['finalize_draft', { reviewed_revision: 1, clarifying_questions: [] }],
      ['finalize_draft', { reviewed_revision: 2, clarifying_questions: [{
        ...shakeChoices, options: [shakeChoices.options[0], { id: 'wrong', label: 'Wrong', effect: { kind: 'replace_item', targetItemIndex: 2, display_name: 'Shake', candidate_ref: 'food_3', amount: 400, unit: 'g' } }],
      }, eggChoices] }],
      ['finalize_draft', { reviewed_revision: 2, clarifying_questions: [shakeChoices, eggChoices] }],
    ] as const;
    const reasoning = { type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'encrypted-reasoning' };
    const responses = steps.map(([name, args], index) => ({
      type: 'function_call', name, call_id: `call_${index}`, arguments: JSON.stringify(args),
      ...(authMode === 'chatgpt_oauth' ? { namespace: 'meal_draft' } : {}),
    }));
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const [index, call] of responses.entries()) {
      const completion = { response: { status: 'completed', output: authMode === 'chatgpt_oauth' && index === 0
        ? [{ ...reasoning, encrypted_content: null }, call] : [call] } };
      const stream = index === 0
        ? event('response.output_item.done', { item: reasoning }) + event('response.output_item.done', { item: call })
          + event('response.completed', authMode === 'chatgpt_oauth' ? completion : {})
        : event('response.completed', completion);
      fetch.mockResolvedValueOnce(new Response(stream));
    }
    const ai = new OpenAIResponsesProvider({ authMode, getAccessToken: () => 'token', fetch });
    const text = 'White bread 2, omlette, protein shake';
    const draft = await captureMealDraft({ provider: ai, catalog: { search }, text, imageDataUrl: image, meal: 'Breakfast' });

    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0]).toMatchObject({ store: false, stream: true, parallel_tool_calls: false });
    const tools = authMode === 'chatgpt_oauth' ? bodies[0].tools[0].tools : bodies[0].tools;
    if (authMode === 'chatgpt_oauth') expect(bodies[0].tools[0]).toMatchObject({ type: 'namespace', name: 'meal_draft' });
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(['search_foods', 'set_draft', 'finalize_draft']);
    expect(bodies[1].input.slice(0, 3)).toEqual([
      { role: 'user', content: [{ type: 'input_text', text }, { type: 'input_image', image_url: image }] },
      reasoning,
      responses[0],
    ]);
    const output = (turn: number) => JSON.parse(bodies[turn].input.at(-1).output);
    expect(bodies[2].input.at(-1)).toMatchObject({ type: 'function_call_output', call_id: 'call_1' });
    expect(output(2).error).toContain('cannot represent a prepared drink');
    expect(output(4)).toMatchObject({ revision: 1, items: [{}, {}, { quantity: { amount: 400, unit: 'ml' }, nutrients: { kcal: 240 } }] });
    expect(output(5)).toMatchObject({ revision: 2, items: [{}, {}, { quantity: { amount: 300, unit: 'ml' }, nutrients: { kcal: 180 } }] });
    expect(output(6).error).toContain('latest revision');
    expect(output(7).error).toContain('cannot represent a prepared drink');
    expect(draft.items.map(row => row.food.name)).toEqual(['White bread', 'Plain omelette', 'Prepared protein shake']);
    expect(draft.items[0]?.quantity).toEqual({ amount: 2, unit: 'slice' });
    expect(draft.items[1]?.quantity).toEqual({ amount: 120, unit: 'g' });
    expect(draft.items[2]).toMatchObject({ quantity: { amount: 300, unit: 'ml' }, provenance_kind: 'ai_estimate', nutrients: { kcal: 180, protein_g: 24 } });
    expect(draft.clarifying_questions.map(question => question.label)).toEqual([shakeBase.label, eggCount.label]);
    expect(draft.clarifying_questions[0]?.options.map(option => option.label)).toEqual(['Water', 'Milk', 'Not sure']);
    const clarified = await applyClarifyingAnswer(draft, 'base', 'milk', { search });
    expect(clarified.items[2]).toMatchObject({ food: { name: 'Protein shake with milk' }, nutrients: { kcal: 240 }, assumption_note: 'Assumes one scoop of whey.' });
    const withEggCount = await applyClarifyingAnswer(clarified, 'eggs', 'three', { search });
    expect(withEggCount.items[1]).toMatchObject({ food: { name: '3-egg omelette' }, quantity: { amount: 180, unit: 'g' } });
    const skippedShake = await applyClarifyingAnswer(withEggCount, 'base', 'not_sure', { search });
    expect(skippedShake.items[2]).toEqual(draft.items[2]);
    expect(skippedShake.items[1]?.quantity).toEqual({ amount: 180, unit: 'g' });
    expect(search).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenCalledTimes(steps.length);
  });

  it('only advances activity when the provider or catalog actually returns', async () => {
    const request = Promise.withResolvers<Awaited<ReturnType<NonNullable<AIProvider['completeWithTools']>>>>();
    const lookup = Promise.withResolvers<{ yours: SearchCandidate[]; database: SearchCandidate[] }>();
    const stages: string[] = [];
    const onActivity = vi.fn();
    const call = (name: string, args: unknown) => [{ type: 'function_call', call_id: name, name, arguments: JSON.stringify(args) }];
    const tools = vi.fn<NonNullable<AIProvider['completeWithTools']>>()
      .mockReturnValueOnce(request.promise)
      .mockResolvedValueOnce(call('set_draft', {
        items: [{ ...item({ amount: 100, unit: 'g' }), candidate_ref: null, food_form: 'other' }], clarification_needs: [],
      }))
      .mockResolvedValueOnce(call('finalize_draft', { reviewed_revision: 1, clarifying_questions: [] }));
    vi.useFakeTimers();
    try {
      const result = captureMealDraft({
        provider: { ...provider(), completeWithTools: tools }, meal: 'Dinner', text: 'Roti',
        catalog: { search: () => lookup.promise }, onStage: stage => stages.push(stage), onActivity,
      });
      await vi.advanceTimersByTimeAsync(10000);
      expect(stages).toEqual(['extracting']);
      expect(onActivity).not.toHaveBeenCalled();
      request.resolve(call('search_foods', { queries: [{ query: 'roti' }] }));
      await vi.advanceTimersByTimeAsync(10000);
      expect(stages).toEqual(['extracting', 'matching']);
      expect(onActivity).toHaveBeenCalledExactlyOnceWith({ kind: 'search', tool: 'search_foods', rows: [{ query: 'roti', candidates: null }] });
      lookup.resolve({ yours: [], database: [] });
      await result;
      expect(stages).toEqual(['extracting', 'matching', 'extracting', 'calculating', 'extracting', 'verifying']);
      expect(onActivity.mock.calls.map(([event]) => event.kind)).toEqual(['search', 'search', 'calculate', 'verify']);
    } finally { vi.useRealTimers(); }
  });

  it('requires choices for flagged uncertainties and accepts a fully specified meal with no questions', async () => {
    const search = vi.fn(async () => ({ yours: [], database: [] }));
    const ai = { ...provider(), completeWithTools: vi.fn<NonNullable<AIProvider['completeWithTools']>>() };
    const call = (id: string, name: string, args: unknown) => [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }];
    const row = { ...item({ amount: 100, unit: 'g' }), candidate_ref: null, food_form: 'other' };
    const noQuestions = { reviewed_revision: 1, clarifying_questions: [] };
    ai.completeWithTools
      .mockResolvedValueOnce(call('search', 'search_foods', { queries: [{ query: 'roti' }] }))
      .mockResolvedValueOnce(call('draft', 'set_draft', { items: [row], clarification_needs: [{ id: 'fat', topic: 'cooking_fat', label: 'Was oil used?' }] }))
      .mockResolvedValueOnce(call('skip', 'finalize_draft', noQuestions))
      .mockImplementationOnce(async request => {
        expect(request.history.at(-1)?.output).toContain('Provide answer choices for each clarification_needs ID');
        return call('final', 'finalize_draft', { reviewed_revision: 1, clarifying_questions: [{
          id: 'fat',
          options: [{ id: 'no', label: 'No oil', effect: { kind: 'none' } }, {
            id: 'yes', label: 'With oil', effect: { kind: 'add_food', query: 'oil', amount: 5, unit: 'g', estimated_fallback_per_100g: { ...fallback, kcal: 900 } },
          }],
        }] });
      })
      .mockResolvedValueOnce(call('search', 'search_foods', { queries: [{ query: 'roti' }] }))
      .mockResolvedValueOnce(call('draft', 'set_draft', { items: [row], clarification_needs: [] }))
      .mockResolvedValueOnce(call('final', 'finalize_draft', noQuestions));
    const options = { provider: ai, catalog: { search }, meal: 'Lunch' };
    const ambiguous = await captureMealDraft({ ...options, text: 'Roti' });
    expect(ambiguous.clarifying_questions[0]?.options.map(option => option.label)).toEqual(['No oil', 'With oil', 'Not sure']);
    const specified = await captureMealDraft({ ...options, text: '100 g roti with no oil' });
    expect(specified.clarifying_questions).toEqual([]);
  });
});

describe('local-grounded drafts against node:sqlite and both compiled packs', () => {
  it('resolves two rotis and one katori dal in one pass, preserves NULL, and writes nothing', async () => {
    const { user, catalog } = await setup();
    const before = await exportBundle(user, '2026-11-23T00:00:00Z');
    const writes = await changes(user);
    const ai = provider(extraction([item(), item({ query: 'dal tadka', display_name: 'Dal tadka', amount: 1, unit: 'katori' })], [fatQuestion]));
    const stages: string[] = [];
    const draft = await captureMealDraft({ provider: ai, catalog, text: '2 rotis and 1 katori dal tadka', meal: 'Lunch', onStage: stage => stages.push(stage) });
    expect(stages).toEqual(['extracting', 'matching', 'calculating']);
    expect(ai.completeJson).toHaveBeenCalledOnce();
    expect(ai.completeJson.mock.calls[0]![0].userText).toBe('2 rotis and 1 katori dal tadka');
    expect(draft.items.map(item => item.food.id)).toEqual(['custom-whole-wheat-roti', 'custom-dal-tadka']);
    expect(draft.totals.nutrients?.kcal).toBeCloseTo(397.2);
    expect(draft.totals.nutrients?.protein_g).toBeCloseTo(16.27);
    expect(draft.totals.nutrients?.carbs_g).toBeCloseTo(63.98);
    expect(draft.totals.nutrients?.fat_g).toBeCloseTo(9.42);
    expect(draft.items[1]?.nutrients.fiber_g).toBeNull();
    expect(draft.items[1]?.unknownCount.fiber_g).toBe(1);
    expect(draft.totals.unknownCount.fiber_g).toBe(1);
    expect(draft.items.every(item => item.provenance_kind === 'database' && item.candidates.length > 0 && item.sourceLabel.length > 0)).toBe(true);
    expect(await changes(user)).toBe(writes);
    expect(await exportBundle(user, '2026-11-23T00:00:00Z')).toEqual(before);
  });
  it('batches all ambiguous items into exactly one second pass and keeps swap candidates', async () => {
    const { catalog } = await setup();
    const ai = provider(extraction([item({ query: 'rice', amount: 100, unit: 'g' }), item({ query: 'rice', amount: 50, unit: 'g' })]), { selections: [{ item_index: 0, chosen_candidate_index: 1 }, { item_index: 1, chosen_candidate_index: 0 }] });
    const draft = await captureMealDraft({ provider: ai, catalog, text: 'rice with rice', meal: 'Lunch' });
    expect(ai.completeJson).toHaveBeenCalledTimes(2);
    const sent = JSON.parse(ai.completeJson.mock.calls[1]![0].userText);
    expect(sent).toHaveLength(2);
    expect(sent[0].candidates.length).toBeGreaterThan(1);
    expect(sent[0].candidates.length).toBeLessThanOrEqual(6);
    expect(draft.items[0]?.food.id).toBe(draft.items[0]?.candidates[1]?.food.id);
    expect(draft.items[0]?.nutrients).toEqual(calculateNutrition(draft.items[0]!.food, draft.items[0]!.quantity));
  });
  it('uses exact Yours matches with merged personal units directly', async () => {
    const { user, catalog } = await setup();
    await new LibraryRepo(user).upsertCustomFood(food({ id: 'my-roti', name: 'Roti', provenance_kind: 'user', source_pack_id: null }));
    await new LibraryRepo(user).upsertUserFoodUnit('my-roti', { label: 'my roti', grams: 55, ml: null });
    const ai = provider(extraction([item({ unit: 'my roti' })]));
    const draft = await captureMealDraft({ provider: ai, catalog, text: 'two of my rotis', meal: 'Lunch' });
    expect(ai.completeJson).toHaveBeenCalledOnce();
    expect(draft.items[0]).toMatchObject({ sourceLabel: 'Yours', provenance_kind: 'user', quantity: { amount: 2, unit: 'my roti' }, nutrients: { kcal: 143 } });
  });
  it('merges personal units on a database match before deterministic calculation', async () => {
    const { user, catalog } = await setup();
    await new LibraryRepo(user).upsertUserFoodUnit('custom-home-pack:custom-dal-tadka', { label: '1 katori', grams: 180, ml: null });
    const ai = provider(extraction([item({ query: 'dal tadka', amount: 1, unit: 'katori' })]));
    const draft = await captureMealDraft({ provider: ai, catalog, text: 'one katori dal', meal: 'Lunch' });
    expect(draft.items[0]?.nutrients.kcal).toBeCloseTo(223.2);
    expect(draft.items[0]?.portion_certainty).toBe('stated');
  });
  it('preserves missing-ingredient counts for a personal recipe with a known fiber subtotal', async () => {
    const { user, catalog } = await setup();
    const roti = (await catalog.search('roti')).database[0]!.food;
    const dal = (await catalog.search('dal tadka')).database[0]!.food;
    await new LibraryRepo(user).upsertMealTemplate({ id: generateId(), name: 'My lunch', version: 1,
      ingredients: [{ food: roti, quantity: { amount: 100, unit: 'g' } }, { food: dal, quantity: { amount: 100, unit: 'g' } }],
      cooked_weight_g: 200, servings_count: 1, notes: null });
    const writes = await changes(user);
    const ai = provider(extraction([item({ query: 'My lunch', amount: 1, unit: 'serving' })]));
    const draft = await captureMealDraft({ provider: ai, catalog, text: 'my lunch', meal: 'Lunch' });
    expect(draft.items[0]?.nutrients.fiber_g).toBe(roti.nutrients.fiber_g);
    expect(draft.items[0]?.unknownCount.fiber_g).toBe(1);
    expect(draft.totals.unknownCount.fiber_g).toBe(1);
    expect(ai.completeJson).toHaveBeenCalledOnce();
    expect(await changes(user)).toBe(writes);
  });
  it.each([false, true])('marks an unmatched or explicitly rejected item as AI estimate (%s)', async rejectLocal => {
    const { catalog } = await setup();
    const input = item({ query: rejectLocal ? 'rice' : 'xenofruit', amount: 125, unit: 'g' });
    const ai = rejectLocal ? provider(extraction([input]), { selections: [{ item_index: 0, chosen_candidate_index: null }] }) : provider(extraction([input]));
    const draft = await captureMealDraft({ provider: ai, catalog, text: 'an exotic meal', meal: 'Dinner' });
    expect(draft.items[0]).toMatchObject({ provenance_kind: 'ai_estimate', sourceLabel: 'AI estimate', food: { source_pack_id: null, source_id: null, source_version: null }, nutrients: { kcal: 250, fiber_g: null } });
    expect(draft.items[0]?.food.provenance_kind).toBe('ai_estimate');
  });
  it('uses the high end of estimate_range for estimated items and unsupported units, and falls back to serving when no range exists', async () => {
    const { catalog } = await setup();
    const aiWithRange = provider(extraction([item({ query: 'dal tadka', unit: 'mysterious bucket', estimate_range: { min_g: 100, max_g: 200 } })]));
    const draftWithRange = await captureMealDraft({ provider: aiWithRange, catalog, text: 'some dal', meal: 'Lunch' });
    expect(draftWithRange.items[0]).toMatchObject({ quantity: { amount: 200, unit: 'g' }, portion_certainty: 'estimated', nutrients: { kcal: 248 }, estimate_range: { min_g: 100, max_g: 200, min_kcal: 124, max_kcal: 248 } });
    expect(draftWithRange.items[0]?.assumption_note).toContain('used high estimate (200 g)');

    // Restaurant AI estimate with non-gram household unit (e.g. "1 burrito") uses max_g (450 g) instead of 100 g fallback
    const burritoAi = provider(extraction([item({
      query: 'Taco Bell Boss Burrito',
      display_name: 'Taco Bell Boss Burrito',
      prep_state: 'prepared',
      amount: 1,
      unit: 'burrito',
      portion_certainty: 'estimated',
      estimate_range: { min_g: 250, max_g: 450 },
      estimated_fallback_per_100g: { kcal: 190, protein_g: 9, carbs_g: 22, fat_g: 7, fiber_g: 2 },
    })]));
    const burritoDraft = await captureMealDraft({ provider: burritoAi, catalog, text: 'Taco Bell Boss Burrito', meal: 'Lunch' });
    expect(burritoDraft.items[0]).toMatchObject({
      provenance_kind: 'ai_estimate',
      quantity: { amount: 450, unit: 'g' },
      portion_certainty: 'estimated',
      nutrients: { kcal: 855, protein_g: 40.5, carbs_g: 99, fat_g: 31.5, fiber_g: 9 },
      estimate_range: { min_g: 250, max_g: 450, min_kcal: 475, max_kcal: 855 },
    });

    // Estimated gram item with estimate_range also uses the highest estimate (max_g)
    const estimatedGramsAi = provider(extraction([item({
      query: 'dal tadka',
      amount: 150,
      unit: 'g',
      portion_certainty: 'estimated',
      estimate_range: { min_g: 120, max_g: 220 },
    })]));
    const estimatedGramsDraft = await captureMealDraft({ provider: estimatedGramsAi, catalog, text: 'a bowl of dal', meal: 'Lunch' });
    expect(estimatedGramsDraft.items[0]).toMatchObject({ quantity: { amount: 220, unit: 'g' }, portion_certainty: 'estimated' });

    // Unsupported unit without estimate_range still falls back safely to default serving
    const aiNoRange = provider(extraction([item({ query: 'dal tadka', unit: 'mysterious bucket', estimate_range: null })]));
    const draftNoRange = await captureMealDraft({ provider: aiNoRange, catalog, text: 'some dal', meal: 'Lunch' });
    expect(draftNoRange.items[0]).toMatchObject({ quantity: { amount: 1, unit: 'serving' }, portion_certainty: 'estimated', nutrients: { kcal: 186 } });
    expect(draftNoRange.items[0]?.assumption_note).toContain('no food-specific conversion');
  });

  it('replaces an AI-estimated item locally via replace_item clarification chips without compounding or extra AI calls', async () => {
    const { catalog } = await setup();
    const burritoQuestion: MealExtraction['clarifying_questions'][number] = {
      id: 'filling',
      topic: 'ingredient',
      label: 'Which filling was in the Boss Burrito?',
      options: [
        {
          id: 'chicken',
          label: 'Chicken',
          effect: {
            kind: 'replace_item',
            targetItemIndex: 0,
            display_name: 'Taco Bell Boss Burrito (Chicken)',
            estimated_fallback_per_100g: { kcal: 170, protein_g: 11, carbs_g: 20, fat_g: 5, fiber_g: 2 },
          },
        },
        {
          id: 'veg',
          label: 'Vegetarian',
          effect: {
            kind: 'replace_item',
            targetItemIndex: 0,
            display_name: 'Taco Bell Boss Burrito (Vegetarian)',
            estimated_fallback_per_100g: { kcal: 150, protein_g: 6, carbs_g: 23, fat_g: 4, fiber_g: 4 },
          },
        },
        { id: 'unsure', label: 'Not sure', effect: { kind: 'none' } },
      ],
    };
    const ai = provider(extraction([item({
      query: 'Taco Bell Boss Burrito',
      display_name: 'Taco Bell Boss Burrito',
      prep_state: 'prepared',
      amount: 1,
      unit: 'burrito',
      portion_certainty: 'estimated',
      estimate_range: { min_g: 250, max_g: 450 },
      estimated_fallback_per_100g: { kcal: 190, protein_g: 9, carbs_g: 22, fat_g: 7, fiber_g: 2 },
    })], [burritoQuestion]));

    const original = await captureMealDraft({ provider: ai, catalog, text: 'Taco Bell Boss Burrito', meal: 'Lunch' });
    expect(original.items[0]?.nutrients.kcal).toBe(855);

    const chicken = await applyClarifyingAnswer(original, 'filling', 'chicken', catalog);
    expect(chicken.items[0]).toMatchObject({
      food: { name: 'Taco Bell Boss Burrito (Chicken)' },
      quantity: { amount: 450, unit: 'g' },
      nutrients: { kcal: 765, protein_g: 49.5 },
    });

    const veg = await applyClarifyingAnswer(chicken, 'filling', 'veg', catalog);
    expect(veg.items[0]).toMatchObject({
      food: { name: 'Taco Bell Boss Burrito (Vegetarian)' },
      quantity: { amount: 450, unit: 'g' },
      nutrients: { kcal: 675, fiber_g: 18 },
    });
    expect(ai.completeJson).toHaveBeenCalledOnce();
  });
  it('adds local Ghee with zero AI calls, and repeating or switching the chip does not compound', async () => {
    const { user, catalog } = await setup();
    const ai = provider(extraction([item()], [fatQuestion]));
    const original = await captureMealDraft({ provider: ai, catalog, text: 'two rotis', meal: 'Lunch' });
    const writes = await changes(user);
    const amended = await applyClarifyingAnswer(original, 'fat', 'ghee', catalog);
    expect(amended.items).toHaveLength(2);
    expect(amended.items[1]).toMatchObject({ food: { id: 'usda-ghee' }, quantity: { amount: 1, unit: '1 tsp' }, nutrients: { kcal: 37.668 } });
    expect(amended.totals.nutrients?.kcal).toBeCloseTo(248.868);
    expect(await applyClarifyingAnswer(amended, 'fat', 'ghee', catalog)).toEqual(amended);
    const removed = await applyClarifyingAnswer(amended, 'fat', 'none', catalog);
    expect(removed.items).toEqual(original.items);
    expect(original.items).toHaveLength(1);
    expect(ai.completeJson).toHaveBeenCalledOnce();
    expect(await changes(user)).toBe(writes);
  });
  it('scales quantities and ranges locally, without mutating the original draft', async () => {
    const { catalog } = await setup();
    const ai = provider(extraction([item({ amount: 100, unit: 'g', estimate_range: { min_g: 80, max_g: 120 } })], [{
      id: 'portion', topic: 'portion', label: 'Portion', options: [{ id: 'half', label: 'Half', effect: { kind: 'scale_item', targetItemIndex: 0, multiplier: 0.5 } }],
    }]));
    const original = await captureMealDraft({ provider: ai, catalog, text: 'roti', meal: 'Lunch' });
    const draft = await applyClarifyingAnswer(original, 'portion', 'half', catalog);
    expect(draft.items[0]).toMatchObject({ quantity: { amount: 50 }, nutrients: { kcal: 132 }, estimate_range: { min_g: 40, max_g: 60, min_kcal: 105.60000000000001, max_kcal: 158.4 } });
    expect(original.items[0]?.quantity.amount).toBe(100);
    expect(ai.completeJson).toHaveBeenCalledOnce();
  });
  it('changes preparation by selecting real source nutrition rather than relabelling it', async () => {
    const { catalog } = await setup();
    const ai = provider(extraction([item({ query: 'cooked basmati rice', amount: 100, unit: 'g' })], [{
      id: 'prep', topic: 'prep_state', label: 'Preparation', options: [{ id: 'raw', label: 'Raw weight', effect: { kind: 'set_prep_state', targetItemIndex: 0, prep_state: 'raw' } }],
    }]));
    const original = await captureMealDraft({ provider: ai, catalog, text: 'rice', meal: 'Lunch' });
    const draft = await applyClarifyingAnswer(original, 'prep', 'raw', catalog);
    expect(original.items[0]?.nutrients.kcal).toBe(130);
    expect(draft.items[0]).toMatchObject({ food: { id: 'usda-basmati-rice-raw', prep_state: 'raw' }, nutrients: { kcal: 349 } });
    expect(ai.completeJson).toHaveBeenCalledOnce();
  });

  it('aborts promptly while a catalog lookup is still pending without blocking retries', async () => {
    const { catalog } = await setup();
    let releaseLookup!: (value: { yours: SearchCandidate[]; database: SearchCandidate[] }) => void;
    let firstLookupStarted = false;
    const slowCatalog = {
      search: vi.fn((query: string, opts?: { limit?: number }) => {
        if (!firstLookupStarted) {
          firstLookupStarted = true;
          return new Promise<{ yours: SearchCandidate[]; database: SearchCandidate[] }>(resolve => { releaseLookup = resolve; });
        }
        return catalog.search(query, opts);
      }),
      userLibrary: catalog.userLibrary,
    };

    const abort = new AbortController();
    const first = captureMealDraft({
      provider: provider(extraction([item()])),
      catalog: slowCatalog,
      text: 'two rotis',
      meal: 'Dinner',
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(releaseLookup).toBeDefined());
    abort.abort();
    await expect(first).rejects.toMatchObject({ name: 'AIError', code: 'timeout' });

    const retry = await captureMealDraft({
      provider: provider(extraction([item()])),
      catalog: slowCatalog,
      text: 'two rotis',
      meal: 'Dinner',
    });
    expect(retry.items).toHaveLength(1);
    releaseLookup({ yours: [], database: [] });
  });

  it('interrupts a stalled agent search_foods lookup at the 75-second deadline', async () => {
    const { catalog } = await setup();
    let searchStarted = false;
    const stalledCatalog = {
      search: vi.fn(() => {
        searchStarted = true;
        return new Promise<{ yours: SearchCandidate[]; database: SearchCandidate[] }>(() => {});
      }),
      userLibrary: catalog.userLibrary,
    };
    const toolProvider: AIProvider = {
      completeJson: vi.fn(),
      completeWithTools: vi.fn(async () => [{
        type: 'function_call' as const,
        call_id: 'call_stalled_search',
        name: 'search_foods',
        arguments: JSON.stringify({ queries: [{ query: 'roti' }] }),
      }]),
    };

    vi.useFakeTimers();
    try {
      const pending = captureMealDraft({
        provider: toolProvider,
        catalog: stalledCatalog,
        text: 'two rotis',
        meal: 'Dinner',
      });
      const handled = expect(pending).rejects.toMatchObject({ name: 'AIError', code: 'timeout' });
      await vi.waitFor(() => expect(searchStarted).toBe(true));
      await vi.advanceTimersByTimeAsync(75_000);
      await handled;
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['timeout', 'quota_exhausted', 'refusal', 'malformed_output'] as const)('keeps storage unchanged on %s', async code => {
    const { user, catalog } = await setup();
    const writes = await changes(user);
    const ai = provider();
    if (code === 'malformed_output') ai.completeJson.mockResolvedValueOnce({ items: 'bad shape' });
    else ai.completeJson.mockRejectedValueOnce(new AIError(code));
    await expect(captureMealDraft({ provider: ai, catalog, text: 'some meal', meal: 'Lunch' })).rejects.toMatchObject({ name: 'AIError', code });
    expect(await changes(user)).toBe(writes);
  });
  it.each([
    { selections: [] }, { selections: [{ item_index: 0, chosen_candidate_index: 99 }] },
    { selections: [{ item_index: 9, chosen_candidate_index: 0 }] },
    { selections: [{ item_index: 0, chosen_candidate_index: 0 }, { item_index: 0, chosen_candidate_index: 1 }] },
  ])('rejects invalid pass-two selections without writes', async selections => {
    const { user, catalog } = await setup(); const writes = await changes(user);
    await expect(captureMealDraft({ provider: provider(extraction([item({ query: 'rice' })]), selections), catalog, text: 'rice', meal: 'Lunch' })).rejects.toMatchObject({ code: 'malformed_output' });
    expect(await changes(user)).toBe(writes);
  });
  it('does not invent zero nutrition when an unmatched item lacks fallback values', async () => {
    const { catalog } = await setup();
    await expect(captureMealDraft({ provider: provider(extraction([item({ query: 'xenofruit', estimated_fallback_per_100g: null })])), catalog, text: 'xenofruit', meal: 'Lunch' })).rejects.toMatchObject({ code: 'malformed_output' });
  });
  it('maps model quantities that overflow deterministic calculations to a clean error', async () => {
    const { user, catalog } = await setup(); const writes = await changes(user);
    const ai = provider(extraction([item({ amount: Number.MAX_VALUE, unit: 'g' })]));
    await expect(captureMealDraft({ provider: ai, catalog, text: 'roti', meal: 'Lunch' })).rejects.toMatchObject({ name: 'AIError', code: 'malformed_output' });
    expect(await changes(user)).toBe(writes);
  });
});

describe('label extraction, validation, search heuristic and PKCE', () => {
  it('transcribes one label in one call and preserves null versus zero', async () => {
    const label = { name: 'Example', brand: null, basis: 'per_100ml', serving_g: null, serving_ml: 250,
      kcal: 60, protein_g: 3, carbs_g: 5, fat_g: 3, fiber_g: null, sugar_g: 0, sat_fat_g: null, sodium_mg: 0 };
    const ai = provider(label);
    expect(await extractNutritionLabel({ provider: ai, imageDataUrl: image })).toEqual(label);
    expect(ai.completeJson).toHaveBeenCalledOnce();
    expect(ai.completeJson.mock.calls[0]![0].imageDataUrl).toBe(image);
  });
  it('rejects label omissions instead of coercing missing values to zero', async () => {
    await expect(extractNutritionLabel({ provider: provider({ kcal: 60 }), imageDataUrl: image })).rejects.toMatchObject({ code: 'malformed_output' });
  });
  it('limits clarifications to two and rejects incomplete effects or invalid indices', () => {
    expect(mealExtractionSchema.safeParse(extraction([item()], [fatQuestion, { ...fatQuestion, id: 'fat2' }, { ...fatQuestion, id: 'fat3' }])).success).toBe(false);
    expect(mealExtractionSchema.safeParse(extraction([item()], [{ ...fatQuestion, options: [{ id: 'x', label: 'x', effect: { kind: 'scale_item', targetItemIndex: 10, multiplier: 2 } }] }])).success).toBe(false);
    expect(mealExtractionSchema.safeParse(extraction([item()], [{ ...fatQuestion, options: [{ id: 'x', label: 'x', effect: { kind: 'add_food' } }] }])).success).toBe(false);
  });
  it.each([['dal', false], ['dal tadka', false], ['2 rotis and 1 katori dal', true], ['rice, dal', true], ['rice with ghee', true], ['2 rotis 1 dal', true]])('classifies %s deterministically', (text, expected) => {
    expect(looksLikeMultiFoodCapture(text as string)).toBe(expected);
  });
  it('exposes current GPT-6 vision model defaults, enforces vision & 2-month freshness, preserves descriptions, and ranks via manifest', async () => {
    expect(DEFAULT_AI_MODEL).toBe('gpt-6.2-sol');
    expect(AI_MODEL_OPTIONS.map(model => model.id)).toEqual(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra']);
    expect(AI_MODEL_OPTIONS.every(model => model.supportsVision)).toBe(true);
    expect(modelSupportsVision('gpt-6.3-sol')).toBe(true);
    expect(modelSupportsVision('gpt-5.2')).toBe(true);
    expect(modelSupportsVision('custom-text-only')).toBe(false);
    expect(modelSupportsVision('whisper-1')).toBe(false);
    expect(modelSupportsVision('custom-vision', [{ id: 'custom-vision', label: 'Vision', supportsVision: true }])).toBe(true);
    expect(modelSupportsVision('custom-text-only', [{ id: 'custom-text-only', label: 'Text only', supportsVision: false }])).toBe(false);

    const nowMs = Date.parse('2026-12-31T00:00:00Z');
    const oauthModels = parseOpenAIModelCatalog({
      models: [
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', description: 'Most capable flagship reasoning model.', visibility: 'list', priority: 0, input_modalities: ['text', 'image'] },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', description: 'Fast, cost-effective everyday model.', visibility: 'list', priority: 1, input_modalities: ['text', 'image'] },
        { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', description: 'Previous flagship model.', visibility: 'list', priority: 2, input_modalities: ['text', 'image'] },
        { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', description: 'Older lightweight model.', visibility: 'list', priority: 3, input_modalities: ['text', 'image'] },
        { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6 Luna', description: 'Obsolete model.', visibility: 'list', priority: 4, input_modalities: ['text', 'image'] },
        { slug: 'gpt-internal-hidden', display_name: 'Hidden', visibility: 'hide', input_modalities: ['text', 'image'] },
        { slug: 'gpt-unlisted-no-vis', display_name: 'Unlisted', input_modalities: ['text', 'image'] },
        { slug: 'gpt-5-mini', display_name: 'GPT-5 mini', visibility: 'list', input_modalities: ['text', 'image'] },
        { slug: 'gpt-web-only', display_name: 'Web Only', visibility: 'list', supported_in_api: false, input_modalities: ['text', 'image'] },
        { slug: 'custom-text-only', display_name: 'Custom Text', visibility: 'list' },
        { slug: 'gpt-6-text-only', display_name: 'GPT-6 Text', visibility: 'list', input_modalities: ['text'] },
      ],
    }, { nowMs });
    // Non-vision models and models older than 2 months (gpt-6-luna, gpt-5.6-luna) are filtered out; descriptions are preserved.
    expect(oauthModels).toEqual([
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        description: 'Most capable flagship reasoning model.',
        supportsVision: true,
        createdAtMs: Date.parse('2026-12-11T00:00:00Z'),
      },
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2 Sol',
        description: 'Fast, cost-effective everyday model.',
        supportsVision: true,
        createdAtMs: Date.parse('2026-11-17T00:00:00Z'),
      },
      {
        id: 'gpt-6.2-astra',
        label: 'GPT-6.2 Astra',
        description: 'Previous flagship model.',
        supportsVision: true,
        createdAtMs: Date.parse('2026-11-17T00:00:00Z'),
      },
    ]);
    // Picks cost-effective Sol instead of flagship Astra at index 0
    expect(pickPreferredAIModel(oauthModels)).toBe('gpt-6.2-sol');

    // Dynamic tier + version ranking handles brand-new generations without manifest updates
    expect(pickPreferredAIModel([
      { id: 'gpt-6.5-astra', label: 'GPT-6.5 Astra', supportsVision: true },
      { id: 'gpt-6.4-sol', label: 'GPT-6.4 Sol', supportsVision: true },
      { id: 'gpt-6.4-terra', label: 'GPT-6.4 Terra', supportsVision: true },
      { id: 'gpt-6.3-terra', label: 'GPT-6.3 Terra', supportsVision: true },
    ])).toBe('gpt-6.4-terra');

    // Unfamiliar future codenames fall back to description hints instead of flagship index 0
    expect(pickPreferredAIModel([
      { id: 'gpt-7-titan', label: 'GPT-7 Titan', description: 'Our most capable flagship model.', supportsVision: true },
      { id: 'gpt-7-spark', label: 'GPT-7 Spark', description: 'Fast, efficient everyday visual model.', supportsVision: true },
    ])).toBe('gpt-7-spark');

    // Whole-token tier matching does not falsely penalize "deep-researcher" as "deep-research"
    expect(pickPreferredAIModel([
      { id: 'gpt-6.4-deep-researcher-terra', label: 'GPT-6.4 Deep Researcher Terra', supportsVision: true },
      { id: 'gpt-6.4-astra', label: 'GPT-6.4 Astra', supportsVision: true },
    ])).toBe('gpt-6.4-deep-researcher-terra');
    expect(pickPreferredAIModel([
      { id: 'gpt-6.4-deep-research', label: 'GPT-6.4 Deep Research', supportsVision: true },
      { id: 'gpt-6.4-sol', label: 'GPT-6.4 Sol', supportsVision: true },
    ])).toBe('gpt-6.4-sol');

    const recentSec = Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000);
    const staleSec = Math.floor(Date.parse('2026-08-01T00:00:00Z') / 1000);
    const exact60DaysSec = Math.floor((nowMs - 60 * 86_400_000) / 1000);
    const over60DaysSec = Math.floor((nowMs - 60 * 86_400_000 - 1_000) / 1000);
    const farFutureSec = Math.floor(Date.parse('2099-01-01T00:00:00Z') / 1000);

    // Exact 60-day boundary is inclusive; 60d + 1s is excluded; null optional fields do not drop valid entries;
    // malformed calendar dates (including space-separated & lowercase 't') and far-future timestamps cannot bypass freshness;
    // explicit empty input_modalities: [] rejects vision; descriptions are preserved verbatim.
    const boundaryModels = parseOpenAIModelCatalog({
      models: [
        { slug: 'gpt-6.3-boundary', display_name: 'GPT-6.3 Boundary', description: '  Leading and trailing spaces  ', visibility: 'list', input_modalities: ['text', 'image'], created: exact60DaysSec, created_at: null, priority: null },
        { slug: 'gpt-6.3-expired', display_name: 'GPT-6.3 Expired', visibility: 'list', input_modalities: ['text', 'image'], created: over60DaysSec },
        { slug: 'gpt-6.3-bad-date', display_name: 'GPT-6.3 Bad Date', visibility: 'list', input_modalities: ['text', 'image'], release_date: '2026-11-31' },
        { slug: 'gpt-6.3-bad-space-date', display_name: 'GPT-6.3 Bad Space Date', visibility: 'list', input_modalities: ['text', 'image'], created_at: '2026-11-31 00:00:00Z' },
        { slug: 'gpt-6.3-bad-lower-t', display_name: 'GPT-6.3 Bad Lower T', visibility: 'list', input_modalities: ['text', 'image'], created_at: '2026-11-31t00:00:00Z' },
        { slug: 'gpt-6.3-future', display_name: 'GPT-6.3 Future', visibility: 'list', input_modalities: ['text', 'image'], created: farFutureSec },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Empty Modalities', visibility: 'list', input_modalities: [], created: recentSec },
      ],
    }, { nowMs });
    expect(boundaryModels.map(m => m.id)).toEqual(['gpt-6.3-boundary']);
    expect(boundaryModels[0]?.description).toBe('  Leading and trailing spaces  ');

    // Catalog containing ONLY implausible timestamps rejects them instead of returning them
    expect(parseOpenAIModelCatalog({
      models: [
        { slug: 'gpt-6.3-future', display_name: 'GPT-6.3 Future', visibility: 'list', input_modalities: ['text', 'image'], created: farFutureSec },
        { slug: 'gpt-6.3-bad-lower-t', display_name: 'GPT-6.3 Bad Lower T', visibility: 'list', input_modalities: ['text', 'image'], created_at: '2026-11-31t00:00:00Z' },
      ],
    }, { nowMs })).toEqual([]);

    // Manifest non_vision_models vetoes vision on OAuth (even with image modality) and bundled IDs
    const vetoManifest: AIModelManifest = {
      ...BUNDLED_AI_MODEL_MANIFEST,
      non_vision_models: ['gpt-6.2-sol'],
    };
    expect(modelSupportsVision('gpt-6.2-sol', undefined, vetoManifest)).toBe(false);
    expect(parseOpenAIModelCatalog({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', input_modalities: ['text', 'image'], created: recentSec },
        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', input_modalities: ['text', 'image'], created: recentSec },
      ],
    }, { manifest: vetoManifest, nowMs }).map(m => m.id)).toEqual(['gpt-6.3-astra']);

    // Undated entry must NOT suppress the newest dated fallback window when all dated models are stale
    const staleWithUndated = parseOpenAIModelCatalog({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', input_modalities: ['text', 'image'], release_date: '2026-10-01' },
        { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6 Luna', visibility: 'list', input_modalities: ['text', 'image'], release_date: '2026-05-01' },
        { slug: 'gpt-custom-undated', display_name: 'Custom Undated', visibility: 'list', input_modalities: ['text', 'image'] },
      ],
    }, { nowMs });
    expect(staleWithUndated.map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-custom-undated']);

    const apiKeyModels = parseOpenAIModelCatalog({
      object: 'list',
      data: [
        { id: 'whisper-1', created: recentSec },
        { id: 'gpt-5.2', created: staleSec },
        { id: 'gpt-5-mini', created: recentSec },
        { id: 'gpt-6.2-astra', created: recentSec },
        { id: 'gpt-6.2-sol-2026-10-15', created: recentSec },
        { id: 'gpt-6.2-sol', created: recentSec },
        { id: 'gpt-5.4-mini', created: recentSec },
        { id: 'gpt-6-luna', created: staleSec },
        { id: 'gpt-6-cyber', created: recentSec },
        { id: 'gpt-6.2-sol-fast' },
      ],
    }, { nowMs });
    // Unverified compound suffix gpt-6.2-sol-fast is not guessed without manifest.vision_models
    expect(apiKeyModels.map(m => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-5.4-mini']);
    expect(pickPreferredAIModel(apiKeyModels, 'gpt-5-mini')).toBe('gpt-6.2-sol');
    expect(pickPreferredAIModel(apiKeyModels, 'gpt-5.4-mini')).toBe('gpt-5.4-mini');

    // API-key discovery admits new verified vision models via vision_models and withdraws via non_vision_models
    const gpt7Manifest: AIModelManifest = {
      ...BUNDLED_AI_MODEL_MANIFEST,
      preferred_models: ['gpt-7-mini'],
      vision_models: [...BUNDLED_AI_MODEL_MANIFEST.vision_models, 'gpt-7-mini'],
      non_vision_models: ['gpt-6.2-astra'],
    };
    const apiKeyWithGpt7 = parseOpenAIModelCatalog({
      object: 'list',
      data: [
        { id: 'gpt-7-mini', created: recentSec },
        { id: 'gpt-7-unverified', created: recentSec },
        { id: 'gpt-6.2-astra', created: recentSec },
      ],
    }, { manifest: gpt7Manifest, nowMs });
    expect(apiKeyWithGpt7.map(m => m.id)).toEqual(['gpt-7-mini']);
    expect(pickPreferredAIModel(apiKeyWithGpt7, undefined, gpt7Manifest)).toBe('gpt-7-mini');

    // Hanging catalog response.json() settles at timeout instead of stalling indefinitely
    await expect(fetchOpenAIModelCatalog({
      getAccessToken: () => 'valid-token',
      timeoutMs: 25,
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      } as unknown as Response),
    })).rejects.toMatchObject({ code: 'timeout' });

    // Safety fallback: if every vision model on an account is older than 60 days, keep the freshest release window
    const allStale = parseOpenAIModelCatalog({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list', input_modalities: ['text', 'image'], release_date: '2026-10-01' },
        { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6 Luna', visibility: 'list', input_modalities: ['text', 'image'], release_date: '2026-05-01' },
      ],
    }, { nowMs });
    expect(allStale.map(m => m.id)).toEqual(['gpt-6.2-sol']);

    // Remote manifest validation: rejects invalid calendar dates, insecure redirects, oversized payloads, and hanging bodies
    expect(normalizeAIModelManifestUrl('http://example.com/ai-models.v1.json')).toBeNull();
    expect(normalizeAIModelManifestUrl(DEFAULT_AI_MODEL_MANIFEST_URL)).toBe(DEFAULT_AI_MODEL_MANIFEST_URL);
    expect(parseAIModelManifest({ schema_version: 99 })).toBeNull();
    expect(parseAIModelManifest({
      schema_version: 1,
      model_release_dates: { 'gpt-6.2-sol': '2026-11-31' },
    })).toBeNull();
    const customManifest: AIModelManifest = {
      ...BUNDLED_AI_MODEL_MANIFEST,
      preferred_models: ['gpt-6.3-terra'],
      hidden_models: ['gpt-6.2-astra'],
    };
    const manifestFetchSpy = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(customManifest));
    const fetchedManifest = await fetchAIModelManifest(DEFAULT_AI_MODEL_MANIFEST_URL, {
      fetch: manifestFetchSpy,
    });
    expect(fetchedManifest).toEqual(customManifest);
    expect(manifestFetchSpy.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'manual' });
    expect(await fetchAIModelManifest('http://insecure.example/manifest.json', {
      fetch: vi.fn<typeof globalThis.fetch>(),
    })).toBeNull();
    // HTTPS -> HTTP redirect is rejected
    expect(await fetchAIModelManifest(DEFAULT_AI_MODEL_MANIFEST_URL, {
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'http://evil.example/ai-models.v1.json' } }),
      ),
    })).toBeNull();
    // Oversized manifest payload is rejected
    expect(await fetchAIModelManifest(DEFAULT_AI_MODEL_MANIFEST_URL, {
      maxBytes: 32,
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(customManifest)),
    })).toBeNull();
    // Hanging response.json() settles at timeout instead of stalling indefinitely
    const hangingManifestResponse = {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => new Promise(() => {}),
    } as unknown as Response;
    expect(await fetchAIModelManifest(DEFAULT_AI_MODEL_MANIFEST_URL, {
      timeoutMs: 25,
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(hangingManifestResponse),
    })).toBeNull();

    const catalogFetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({
        models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', description: 'Everyday model.', visibility: 'list', input_modalities: ['text', 'image'] }],
      }));
    const fetched = await fetchOpenAIModelCatalog({
      getAccessToken: () => 'expired-token',
      onAuthExpiredRetry: async () => 'fresh-token',
      fetch: catalogFetch,
      nowMs,
    });
    expect(fetched).toEqual([{
      id: 'gpt-6.2-sol',
      label: 'GPT-6.2 Sol',
      description: 'Everyday model.',
      supportsVision: true,
      createdAtMs: Date.parse('2026-11-17T00:00:00Z'),
    }]);
    expect(catalogFetch).toHaveBeenCalledTimes(2);
    expect(catalogFetch.mock.calls[0]![0]).toBe(OPENAI_MODELS_ENDPOINT);
    expect((catalogFetch.mock.calls[1]![1]?.headers as Record<string, string>).Authorization).toBe('Bearer fresh-token');

    // Model catalog 403 plan eligibility rejects as plan_ineligible without attempting OAuth refresh
    const onEligibilityRetry = vi.fn(async () => 'should-not-be-called');
    await expect(fetchOpenAIModelCatalog({
      getAccessToken: () => 'valid-oauth-token',
      onAuthExpiredRetry: onEligibilityRetry,
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        Response.json({ error: { code: 'subscription_sharing_user_not_eligible' } }, { status: 403 }),
      ),
    })).rejects.toMatchObject({ name: 'AIError', code: 'plan_ineligible' });
    expect(onEligibilityRetry).not.toHaveBeenCalled();

    // Aborting while response.json() is resolving must reject as timeout rather than publishing stale data
    const abortCtrl = new AbortController();
    let releaseJson!: (value: unknown) => void;
    const delayedResponse = {
      ok: true,
      status: 200,
      json: () => new Promise(resolve => { releaseJson = resolve; }),
    } as unknown as Response;
    const pendingCatalog = fetchOpenAIModelCatalog({
      getAccessToken: () => 'valid-token',
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(delayedResponse),
      signal: abortCtrl.signal,
    });
    await vi.waitFor(() => expect(releaseJson).toBeDefined());
    abortCtrl.abort();
    releaseJson({ models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' }] });
    await expect(pendingCatalog).rejects.toMatchObject({ code: 'timeout' });
  });
  it('generates cryptographically random PKCE S256 and a 127.0.0.1 authorization URL', async () => {
    const pair = await generatePkcePair(); const other = await generatePkcePair();
    expect(pair.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.codeChallenge).toBe(createHash('sha256').update(pair.codeVerifier).digest('base64url'));
    expect(pair.state).not.toBe(other.state); expect(pair.codeVerifier).not.toBe(other.codeVerifier);
    expect(pair.nonce).toBeTruthy(); expect(pair.nonce).not.toBe(other.nonce);
    const url = new URL(buildAuthorizationUrl({ clientId: 'oaiapp_test', port: 49152, ...pair }));
    expect(`${url.origin}${url.pathname}`).toBe(OPENAI_AUTHORIZE_ENDPOINT);
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:49152/callback');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(pair.state);
    expect(url.searchParams.get('nonce')).toBe(pair.nonce);
    expect(url.searchParams.get('resource')).toBe(OPENAI_API_RESOURCE);
    expect(url.searchParams.get('scope')).toContain('resource.invoke');
    expect(url.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct');
    expect(url.toString()).not.toContain(pair.codeVerifier);
  });
  it('sends ext_agent_host_id and agent_name_hint on dynamic registration, and omits agent_name_hint on re-auth', async () => {
    const pair = await generatePkcePair();
    const hostId = 'urn:uuid:11111111-2222-4333-8444-555555555555';
    const dynamicUrl = new URL(buildAuthorizationUrl({
      clientId: OPENAI_DYNAMIC_CLIENT_ID,
      port: 49152,
      ...pair,
      extAgentHostId: hostId,
      agentNameHint: DEFAULT_AGENT_NAME_HINT,
    }));
    expect(dynamicUrl.searchParams.get('client_id')).toBe(OPENAI_DYNAMIC_CLIENT_ID);
    expect(dynamicUrl.searchParams.get('ext_agent_host_id')).toBe(hostId);
    expect(dynamicUrl.searchParams.get('agent_name_hint')).toBe(DEFAULT_AGENT_NAME_HINT);

    const reauthUrl = new URL(buildAuthorizationUrl({
      clientId: 'oaiapp_issued_123',
      port: 49152,
      ...pair,
      extAgentHostId: hostId,
      agentNameHint: DEFAULT_AGENT_NAME_HINT,
    }));
    expect(reauthUrl.searchParams.get('client_id')).toBe('oaiapp_issued_123');
    expect(reauthUrl.searchParams.get('ext_agent_host_id')).toBe(hostId);
    expect(reauthUrl.searchParams.has('agent_name_hint')).toBe(false);
  });
  it('supports an injected native PKCE crypto provider for Hermes runtimes without WebCrypto', async () => {
    const provider = {
      getRandomBytes: async (count: number) => new Uint8Array(Array.from({ length: count }, (_, index) => (index * 17 + 3) & 0xff)),
      sha256: async (data: Uint8Array) => new Uint8Array(createHash('sha256').update(data).digest()),
    };
    const pair = await generatePkcePair(provider);
    expect(pair.codeChallenge).toBe(createHash('sha256').update(pair.codeVerifier).digest('base64url'));
  });
  it('exchanges a code with PKCE, refreshes expired tokens, and revokes on disconnect', async () => {
    const pair = await generatePkcePair();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' }))
      .mockResolvedValueOnce(Response.json({ access_token: 'fresh-token', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-2' }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const options = { clientId: 'oaiapp_test', port: 49152, code: 'test-code', codeVerifier: pair.codeVerifier, state: pair.state, expectedState: pair.state, fetch };
    expect(await exchangeAuthorizationCode(options)).toMatchObject({ access_token: 'test-token', refresh_token: 'refresh-1' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(OPENAI_TOKEN_ENDPOINT);
    expect(init?.credentials).toBe('omit');
    const body = new URLSearchParams(init!.body as string);
    expect(body.get('code_verifier')).toBe(pair.codeVerifier);
    expect(body.get('redirect_uri')).toBe('http://127.0.0.1:49152/callback');
    expect(body.get('resource')).toBe(OPENAI_API_RESOURCE);
    expect(body.has('client_secret')).toBe(false);
    await expect(exchangeAuthorizationCode({ ...options, state: 'forged-state' })).rejects.toMatchObject({ code: 'auth_expired' });
    expect(await refreshAccessToken({ clientId: 'oaiapp_test', refreshToken: 'refresh-1', fetch })).toMatchObject({ access_token: 'fresh-token', refresh_token: 'refresh-2' });
    const [refreshUrl, refreshInit] = fetch.mock.calls[1]!;
    expect(refreshUrl).toBe(OPENAI_TOKEN_ENDPOINT);
    expect(new URLSearchParams(refreshInit!.body as string).get('grant_type')).toBe('refresh_token');
    expect(await revokeOAuthToken({ clientId: 'oaiapp_test', token: 'refresh-2', fetch })).toBe(true);
    expect(fetch.mock.calls[2]![0]).toBe(OPENAI_REVOKE_ENDPOINT);
  });
  it('classifies token transport errors without exposing raw diagnostics', async () => {
    const pair = await generatePkcePair();
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('fetch failed', {
      cause: new Error('SSLHandshakeException with private connection metadata'),
    }));
    const result = exchangeAuthorizationCode({
      clientId: 'oaiapp_test', port: 49152, code: 'test-code', codeVerifier: pair.codeVerifier,
      state: pair.state, expectedState: pair.state, fetch,
    });
    await expect(result).rejects.toMatchObject({ code: 'network', transport: 'tls' });
    await expect(result).rejects.not.toThrow('private connection metadata');
  });
  it('retries once with a refreshed OAuth token on 401 and falls back to response.text() when response.body is absent', async () => {
    const ssePayload = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output_text":"{\\"ok\\":true}"}}\n\n';
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: null,
        text: async () => ssePayload,
      } as unknown as Response);
    const onAuthExpiredRetry = vi.fn(async () => 'refreshed-oauth-token');
    const provider = new OpenAIResponsesProvider({
      authMode: 'chatgpt_oauth',
      getAccessToken: () => 'stale-oauth-token',
      onAuthExpiredRetry,
      fetch,
    });
    expect(await provider.completeJson({ instructions: 'Return JSON', userText: 'hi' })).toEqual({ ok: true });
    expect(onAuthExpiredRetry).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((fetch.mock.calls[1]![1]!.headers as Record<string, string>).Authorization).toBe('Bearer refreshed-oauth-token');
  });
  it.each([0, -1, 65536, 1.5])('rejects invalid loopback port %s', port => { expect(() => loopbackRedirectUri(port)).toThrow('Invalid loopback port'); });
  it('clearly surfaces the native listener requirement', async () => {
    await expect(unavailableLoopbackAuthPort.listen({ host: '127.0.0.1', path: '/callback', expectedState: 'state' })).rejects.toThrow('Loopback listener requires mobile dev build');
  });
  it('checks exact plan-sharing scope tokens', () => {
    expect(hasRequiredOAuthScope(`openid profile ${OPENAI_REQUIRED_PLAN_SCOPE} offline_access`)).toBe(true);
    expect(hasRequiredOAuthScope('openid profile email')).toBe(false);
    expect(hasRequiredOAuthScope(`${OPENAI_REQUIRED_PLAN_SCOPE}.extra`)).toBe(false);
    expect(hasRequiredOAuthScope(undefined)).toBe(false);
  });
  it('verifies RS256 OAuth ID tokens against JWKS, nonce, audience, issuer, and expiry', async () => {
    clearOAuthJwksCache();
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-rsa-key-1', alg: 'RS256', use: 'sig' };
    const encodePart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signToken = (payload: Record<string, unknown>, headerOverrides: Record<string, unknown> = {}) => {
      const header = { alg: 'RS256', typ: 'JWT', kid: 'test-rsa-key-1', ...headerOverrides };
      const signingInput = `${encodePart(header)}.${encodePart(payload)}`;
      const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey).toString('base64url');
      return `${signingInput}.${signature}`;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const validPayload = {
      iss: OPENAI_ISSUER,
      aud: 'oaiapp_test',
      sub: 'user-subject-42',
      nonce: 'expected-nonce',
      iat: nowSec - 10,
      exp: nowSec + 600,
    };
    const validToken = signToken(validPayload);
    const jwksFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ keys: [jwk] }));
    const nativeCrypto = {
      getRandomBytes: async (count: number) => new Uint8Array(count),
      sha256: async (data: Uint8Array) => new Uint8Array(createHash('sha256').update(data).digest()),
    };

    const claims = await verifyOAuthIdToken({
      idToken: validToken,
      expectedAudience: 'oaiapp_test',
      expectedNonce: 'expected-nonce',
      fetch: jwksFetch,
      pkceCrypto: nativeCrypto,
    });
    expect(claims).toMatchObject({ sub: 'user-subject-42', aud: 'oaiapp_test', iss: OPENAI_ISSUER, nonce: 'expected-nonce' });

    const [h, p, s] = validToken.split('.');
    const tamperedSig = `${s!.startsWith('A') ? 'B' : 'A'}${s!.slice(1)}`;
    await expect(verifyOAuthIdToken({
      idToken: `${h}.${p}.${tamperedSig}`,
      expectedAudience: 'oaiapp_test',
      expectedNonce: 'expected-nonce',
      fetch: jwksFetch,
    })).rejects.toMatchObject({ code: 'auth_expired' });

    await expect(verifyOAuthIdToken({
      idToken: signToken({ ...validPayload, nonce: 'wrong-nonce' }),
      expectedAudience: 'oaiapp_test',
      expectedNonce: 'expected-nonce',
      fetch: jwksFetch,
    })).rejects.toMatchObject({ code: 'auth_expired' });

    await expect(verifyOAuthIdToken({
      idToken: signToken({ ...validPayload, aud: 'other-client' }),
      expectedAudience: 'oaiapp_test',
      expectedNonce: 'expected-nonce',
      fetch: jwksFetch,
    })).rejects.toMatchObject({ code: 'auth_expired' });

    await expect(verifyOAuthIdToken({
      idToken: signToken({ ...validPayload, iss: 'https://evil.example' }),
      expectedAudience: 'oaiapp_test',
      expectedNonce: 'expected-nonce',
      fetch: jwksFetch,
    })).rejects.toMatchObject({ code: 'auth_expired' });

    await expect(verifyOAuthIdToken({
      idToken: signToken({ ...validPayload, exp: nowSec - 120 }),
      expectedAudience: 'oaiapp_test',
      expectedNonce: 'expected-nonce',
      fetch: jwksFetch,
    })).rejects.toMatchObject({ code: 'auth_expired' });
  });
});

describe('AI target meal selection', () => {
  it('requires affirmative destination phrasing and handles custom or case-distinct slots safely', () => {
    const sections = ['Breakfast', 'Lunch', 'Snack', 'Dinner'];
    // Affirmative destination intent
    expect(promptMentionsMeal('I had this for breakfast', 'Breakfast')).toBe(true);
    expect(promptMentionsMeal('Breakfast: 2 eggs and toast', 'Breakfast')).toBe(true);
    expect(promptMentionsMeal('My breakfast was oats', 'Breakfast')).toBe(true);
    expect(promptMentionsMeal('Actually, that was lunch', 'Lunch')).toBe(true);
    expect(promptMentionsMeal('Move this to snack', 'Snack')).toBe(true);
    expect(promptMentionsMeal('Log as afternoon snack', 'Snack')).toBe(true);
    expect(promptMentionsMeal('Actually, breakfast', 'Breakfast')).toBe(true);

    // Non-destination mentions, negations, dish names, and URLs must be rejected
    expect(promptMentionsMeal('one breakfast burrito', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('I ate a breakfast sandwich', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('for a breakfast burrito', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('this was not breakfast', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal("wasn't for breakfast", 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('Two eggs, not intended for breakfast', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal("I don't want to log this for breakfast", 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('Not breakfast, I had this for lunch', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('Not breakfast, I had this for lunch', 'Lunch')).toBe(true);
    expect(promptMentionsMeal('https://example.com/breakfast/recipe', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('2 eggs', 'Breakfast')).toBe(false);
    expect(promptMentionsMeal('', 'Breakfast')).toBe(false);

    // Incidental multi-meal mention is ambiguous and must keep the default meal
    expect(resolveTargetMeal(
      'Dinner',
      'Breakfast',
      sections,
      'I bought milk for breakfast, then ate this sandwich for lunch',
    )).toEqual({ meal: 'Dinner', matched: false, reason: 'not_stated' });

    // Prototype property names (e.g. "Constructor") must not throw
    expect(resolveTargetMeal('Dinner', 'Constructor', ['Dinner', 'Constructor'], 'log this for Constructor')).toEqual({
      meal: 'Constructor',
      matched: true,
    });

    // Case-distinct slots are preserved; exact match requires matching case in the prompt too
    const caseDistinct = ['Breakfast', 'Lunch', 'lunch', 'Dinner'];
    expect(resolveTargetMeal('Dinner', 'lunch', caseDistinct, 'I had this for my lunch')).toEqual({
      meal: 'lunch',
      matched: true,
    });
    expect(resolveTargetMeal('Dinner', 'lunch', caseDistinct, 'Not intended for lunch')).toEqual({
      meal: 'Dinner',
      matched: false,
      reason: 'not_stated',
    });
    expect(resolveTargetMeal('Dinner', 'Lunch', caseDistinct, 'For a Lunch Burrito')).toEqual({
      meal: 'Dinner',
      matched: false,
      reason: 'not_stated',
    });
    expect(resolveTargetMeal('Dinner', 'lunch', caseDistinct, 'Log this for Lunch')).toEqual({
      meal: 'Dinner',
      matched: false,
      reason: 'not_stated',
    });
    expect(resolveTargetMeal('Dinner', 'LUNCH', caseDistinct, 'I had this for lunch')).toEqual({
      meal: 'Dinner',
      matched: false,
      reason: 'unknown',
    });

    expect(resolveTargetMeal('Dinner', null, sections, '2 eggs')).toEqual({ meal: 'Dinner', matched: true });
    expect(resolveTargetMeal('Dinner', undefined, sections, '2 eggs')).toEqual({ meal: 'Dinner', matched: true });
    expect(resolveTargetMeal('Dinner', '  breakfast ', sections, 'I had this for breakfast')).toEqual({ meal: 'Breakfast', matched: true });
    expect(resolveTargetMeal('Dinner', 'breakfast', sections, 'one breakfast burrito')).toEqual({ meal: 'Dinner', matched: false, reason: 'not_stated' });
    expect(resolveTargetMeal('Dinner', 'breakfast', sections, 'this was not breakfast')).toEqual({ meal: 'Dinner', matched: false, reason: 'not_stated' });
    expect(resolveTargetMeal('Dinner', 'breakfast', sections, '')).toEqual({ meal: 'Dinner', matched: false, reason: 'not_stated' });
    expect(resolveTargetMeal('Dinner', 'Brunch', sections, 'had brunch')).toEqual({ meal: 'Dinner', matched: false, reason: 'unknown' });
  });

  it('overrides the default meal in JSON mode only when target_meal matches an available meal stated in the prompt', async () => {
    const { catalog } = await setup();
    const meals = ['Breakfast', 'Lunch', 'Snack', 'Dinner'];

    const keptProvider = provider({ ...extraction([item()]), target_meal: null });
    const kept = await captureMealDraft({
      provider: keptProvider, catalog, text: '2 rotis', meal: 'Dinner', availableMeals: meals,
    });
    expect(kept.meal).toBe('Dinner');
    expect(kept.requested_meal).toBeUndefined();

    const movedProvider = provider({ ...extraction([item()]), target_meal: 'breakfast' });
    const moved = await captureMealDraft({
      provider: movedProvider, catalog, text: 'I had 2 rotis for breakfast', meal: 'Dinner', availableMeals: meals,
    });
    expect(moved.meal).toBe('Breakfast');
    expect(moved.requested_meal).toBe('Dinner');
    expect(movedProvider.completeJson.mock.calls[0]![0].instructions).toContain('Current selected meal section: "Dinner"');

    // Photo-only or unprompted meal override must be ignored even if AI proposes one.
    const unpromptedProvider = provider({ ...extraction([item()]), target_meal: 'Breakfast' });
    const unprompted = await captureMealDraft({
      provider: unpromptedProvider, catalog, text: '2 eggs', imageDataUrl: image, meal: 'Dinner', availableMeals: meals,
    });
    expect(unprompted.meal).toBe('Dinner');
    expect(unprompted.requested_meal).toBeUndefined();

    const unknownProvider = provider({ ...extraction([item()]), target_meal: 'Supper' });
    const fallbackMeal = await captureMealDraft({
      provider: unknownProvider, catalog, text: '2 rotis for supper', meal: 'Dinner', availableMeals: meals,
    });
    expect(fallbackMeal.meal).toBe('Dinner');
    expect(fallbackMeal.requested_meal).toBeUndefined();
  });

  it('validates target_meal in tool-driven drafts and preserves clarifications on meal-only revisions', async () => {
    const candidate = (record: ReturnType<typeof food>): SearchCandidate => ({
      food: record, sourceLabel: 'Fixture catalog', bucket: 'database', packPriority: 0,
      matchTier: 0, prepStateMatch: true, withinPackRank: 0, matchedAlias: null,
    });
    const oats = food({ id: 'oats', name: 'Rolled oats', units: [{ label: 'cup', grams: 80, ml: null }] });
    const search = vi.fn(async () => ({ yours: [], database: [candidate(oats)] }));
    const draftRow = {
      ...item({ query: 'oats', display_name: 'Rolled oats', amount: 1, unit: 'cup' }),
      candidate_ref: 'food_1', food_form: 'other',
    };
    const steps = [
      ['search_foods', { queries: [{ query: 'oats' }] }],
      ['set_draft', { items: [draftRow], clarification_needs: [], target_meal: 'Brunch' }],
      ['set_draft', { items: [draftRow], clarification_needs: [], target_meal: 'Lunch' }],
      ['set_draft', {
        items: [draftRow],
        clarification_needs: [{ id: 'portion', topic: 'portion', label: 'Bowl size' }],
        target_meal: 'breakfast',
      }],
      ['finalize_draft', {
        reviewed_revision: 1,
        clarifying_questions: [{
          id: 'portion',
          options: [
            { id: 'regular', label: '1 cup', effect: { kind: 'none' } },
            { id: 'large', label: '1.5 cups', effect: { kind: 'scale_item', targetItemIndex: 0, multiplier: 1.5 } },
          ],
        }],
      }],
    ] as const;

    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const [index, [name, args]] of steps.entries()) {
      const call = { type: 'function_call', name, call_id: `meal_call_${index}`, arguments: JSON.stringify(args) };
      fetch.mockResolvedValueOnce(new Response(event('response.completed', { response: { status: 'completed', output: [call] } })));
    }
    const ai = new OpenAIResponsesProvider({ authMode: 'api_key', getAccessToken: () => 'token', fetch });
    const text = 'I had a bowl of oats for breakfast';
    const proposal = await captureMealDraft({
      provider: ai,
      catalog: { search },
      text,
      meal: 'Dinner',
      availableMeals: ['Breakfast', 'Lunch', 'Snack', 'Dinner'],
    });

    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0].instructions).toContain('Current selected meal section: "Dinner"');
    expect(bodies[0].instructions).toContain('"Breakfast", "Lunch", "Snack", "Dinner"');
    expect(bodies[0].input[0]).toEqual({ role: 'user', content: [{ type: 'input_text', text }] });
    expect(JSON.parse(bodies[2].input.at(-1).output).error).toContain('Unknown target_meal');
    expect(JSON.parse(bodies[3].input.at(-1).output).error).toContain('explicitly mentioned');
    expect(JSON.parse(bodies[4].input.at(-1).output).meal).toBe('Breakfast');

    expect(proposal.meal).toBe('Breakfast');
    expect(proposal.requested_meal).toBe('Dinner');

    const answered = await applyClarifyingAnswer(proposal, 'portion', 'large', { search });
    expect(answered.meal).toBe('Breakfast');
    expect(answered.requested_meal).toBe('Dinner');
    expect(answered.items[0]!.quantity.amount).toBe(1.5);

    // Meal-only revision moves destination while preserving answered clarifications and chips.
    const moveRevision = await reviseMealDraft({
      provider: provider({ portions: [], remove: [], additions: '', target_meal: 'Lunch' }),
      catalog: { search },
      text: 'Actually that was lunch',
      meal: answered.meal,
      availableMeals: ['Breakfast', 'Lunch', 'Snack', 'Dinner'],
    }, answered);
    expect(moveRevision.meal).toBe('Lunch');
    expect(moveRevision.requested_meal).toBe('Dinner');
    expect(moveRevision.clarifying_questions).toEqual(answered.clarifying_questions);
    expect(moveRevision.answers).toEqual(answered.answers);
    expect(moveRevision.base_items).toEqual(answered.base_items);
  });
});
