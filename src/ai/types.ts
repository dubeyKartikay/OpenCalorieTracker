import type { z } from 'zod';
import type { SearchOptions, SearchCandidate } from '../catalog/types';
import type { NutrientAggregate, Quantity } from '../domain';
import { BUNDLED_AI_MODEL_MANIFEST, type AIModelManifest } from './modelManifest';
import type * as schemas from './schemas';

export type AIAuthMode = 'disconnected' | 'chatgpt_oauth' | 'api_key';
export type AIModelsCatalogState = 'idle' | 'loading' | 'loaded' | 'empty' | 'error';
export type MealCaptureStage = 'extracting' | 'matching' | 'calculating' | 'verifying';
export type DraftActivity =
  | { kind: 'search'; tool?: 'search_foods' | 'search_open_food_facts'; rows: { query: string; candidates: string[] | null; unavailable?: boolean }[] }
  | { kind: 'calculate'; tool?: 'set_draft'; nutrients: NutrientAggregate['nutrients']; count: number; estimated: number }
  | { kind: 'verify'; count: number };
export type DraftTurn = { text: string; activity: DraftActivity[]; elapsedMs: number };
export interface AIModelOption {
  id: string;
  label: string;
  description?: string | undefined;
  supportsVision: boolean;
  createdAtMs?: number | undefined;
}
/** Fallback defaults when offline or disconnected before the account's live /v1/models catalog loads. */
export const AI_MODEL_OPTIONS: readonly AIModelOption[] = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', supportsVision: true },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', supportsVision: true },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', supportsVision: true },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', supportsVision: true },
];
export const DEFAULT_AI_MODEL = 'gpt-6.2-sol';
export const LEGACY_RETIRED_AI_MODELS = new Set<string>(['gpt-5', 'gpt-5-mini']);

const NON_VISION_MODEL_PATTERN = /^(?:gpt-3\.5|o1-mini|text-|whisper|tts|dall-e|babbage|davinci|omni-moderation)|(?:^|-)(?:audio|realtime|transcribe|tts|embedding|moderation|instruct|search)(?:-|$)/i;
const DOCUMENTED_VISION_MODEL_PATTERN = /^(?:gpt-(?:6(?:\.\d+)?|5(?:\.\d+)?|4\.1|4o)|o[34])(?:-(?:astra|sol|terra|luna|pro|mini|nano|codex|instant|thinking))?$/i;

export function modelSupportsVision(
  modelId: string,
  knownModels?: readonly AIModelOption[],
  manifest?: AIModelManifest | null,
): boolean {
  const trimmed = modelId.trim();
  if (!trimmed || NON_VISION_MODEL_PATTERN.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  const activeManifest = manifest ?? BUNDLED_AI_MODEL_MANIFEST;
  if (activeManifest.non_vision_models.some(id => id.toLowerCase() === lower)) {
    return false;
  }
  const known = knownModels?.find(option => option.id === modelId)
    ?? AI_MODEL_OPTIONS.find(option => option.id === modelId);
  if (known) return known.supportsVision;
  if (activeManifest.vision_models.some(id => id.toLowerCase() === lower)) {
    return true;
  }
  return DOCUMENTED_VISION_MODEL_PATTERN.test(trimmed);
}

const DEFAULT_PREFERRED_TIERS = ['terra', 'sol', 'luna', 'mini', 'nano'] as const;
const DEFAULT_DEPRIORITIZED_TIERS = ['astra', 'pro', 'max', 'codex', 'deep-research'] as const;
const EFFICIENT_DESCRIPTION_HINT = /\b(?:efficient|fast|lightweight|everyday|cost[- ]effective|visual|quick)\b/i;
const HEAVY_DESCRIPTION_HINT = /\b(?:most capable|flagship|frontier|complex|deep research|heavy)\b/i;

function matchesTier(modelId: string, tier: string): boolean {
  const idTokens = modelId.toLowerCase().split('-').filter(Boolean);
  const tierTokens = tier.toLowerCase().split('-').filter(Boolean);
  if (tierTokens.length === 0 || tierTokens.length > idTokens.length) return false;
  for (let start = 0; start <= idTokens.length - tierTokens.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < tierTokens.length; offset += 1) {
      if (idTokens[start + offset] !== tierTokens[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

function parseModelVersionScore(modelId: string): number {
  const gptMatch = /^gpt-(\d+)(?:\.(\d+))?/i.exec(modelId);
  if (gptMatch) {
    const major = Number(gptMatch[1]);
    const minor = gptMatch[2] ? Number(gptMatch[2]) : 0;
    return major * 100 + minor;
  }
  const oMatch = /^o(\d+)/i.exec(modelId);
  if (oMatch) return Number(oMatch[1]) * 10;
  return 0;
}

function scoreModelForDefault(
  option: AIModelOption,
  preferredTiers: readonly string[],
  deprioritizedTiers: readonly string[],
): number {
  let tierScore = 20;
  if (deprioritizedTiers.some(tier => matchesTier(option.id, tier))) {
    tierScore = -100;
  } else {
    const preferredIdx = preferredTiers.findIndex(tier => matchesTier(option.id, tier));
    if (preferredIdx >= 0) {
      tierScore = 100 - preferredIdx * 10;
    } else if (option.description) {
      if (EFFICIENT_DESCRIPTION_HINT.test(option.description)) tierScore += 15;
      if (HEAVY_DESCRIPTION_HINT.test(option.description)) tierScore -= 25;
    }
  }
  return tierScore;
}

export function pickPreferredAIModel(
  models: readonly AIModelOption[],
  currentModel?: string,
  manifest?: AIModelManifest | null,
): string {
  const activeManifest = manifest ?? BUNDLED_AI_MODEL_MANIFEST;
  const hidden = new Set(activeManifest.hidden_models.map(id => id.toLowerCase()));
  const visionModels = models.filter(option => option.supportsVision && !hidden.has(option.id.toLowerCase()));
  const pool = visionModels.length > 0
    ? visionModels
    : models.filter(option => !hidden.has(option.id.toLowerCase()));
  if (pool.length === 0) return DEFAULT_AI_MODEL;

  if (
    currentModel
    && !LEGACY_RETIRED_AI_MODELS.has(currentModel)
    && !hidden.has(currentModel.toLowerCase())
    && pool.some(option => option.id === currentModel)
  ) {
    return currentModel;
  }

  for (const preferred of activeManifest.preferred_models) {
    if (pool.some(option => option.id === preferred)) return preferred;
  }

  const preferredTiers = activeManifest.preferred_tiers.length > 0
    ? activeManifest.preferred_tiers
    : DEFAULT_PREFERRED_TIERS;
  const deprioritizedTiers = activeManifest.deprioritized_tiers.length > 0
    ? activeManifest.deprioritized_tiers
    : DEFAULT_DEPRIORITIZED_TIERS;

  let best = pool[0]!;
  let bestTierScore = scoreModelForDefault(best, preferredTiers, deprioritizedTiers);
  let bestVersion = parseModelVersionScore(best.id);
  let bestCreated = best.createdAtMs ?? 0;

  for (let i = 1; i < pool.length; i += 1) {
    const candidate = pool[i]!;
    const tierScore = scoreModelForDefault(candidate, preferredTiers, deprioritizedTiers);
    const version = parseModelVersionScore(candidate.id);
    const created = candidate.createdAtMs ?? 0;
    const isBetter =
      tierScore > bestTierScore
      || (tierScore === bestTierScore && version > bestVersion)
      || (tierScore === bestTierScore && version === bestVersion && created > bestCreated);
    if (isBetter) {
      best = candidate;
      bestTierScore = tierScore;
      bestVersion = version;
      bestCreated = created;
    }
  }

  return best.id;
}
export type AIErrorCode = 'not_connected' | 'timeout' | 'network' | 'quota_exhausted' | 'auth_expired' | 'plan_ineligible' | 'refusal' | 'malformed_output' | 'unsupported_media';
const messages: Record<AIErrorCode, string> = {
  not_connected: 'Connect AI to analyse this meal, or continue with manual entry.',
  timeout: 'AI took longer than expected. Try again or continue with manual entry.',
  network: 'AI could not connect. Try again or continue with manual entry.',
  quota_exhausted: 'The AI allowance is currently unavailable. Try later or continue with manual entry.',
  auth_expired: 'The AI connection needs to be renewed. Reconnect or continue with manual entry.',
  plan_ineligible: 'The selected ChatGPT plan or workspace cannot be used for AI inference. Use an OpenAI API key or continue with manual entry.',
  refusal: 'AI could not analyse this input. Try another description or continue with manual entry.',
  malformed_output: 'AI could not produce a usable draft. Try again or continue with manual entry.',
  unsupported_media: 'This image format or model is not supported. Choose another image or use text entry.',
};
/** Never carry provider response bodies, credentials, or raw exception messages into UI copy. */
export class AIError extends Error {
  constructor(readonly code: AIErrorCode) { super(messages[code]); this.name = 'AIError'; }
}
export interface AICompletionRequest {
  instructions: string;
  userText: string;
  imageDataUrl?: string | undefined;
  model?: string | undefined;
  signal?: AbortSignal | undefined;
}
export type AIResponseItem = Record<string, unknown>;
export interface AIResponseTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: false;
}
export interface AIToolRequest extends AICompletionRequest {
  tools: readonly AIResponseTool[];
  history: readonly AIResponseItem[];
}
export interface AIProvider {
  completeJson(request: AICompletionRequest): Promise<unknown>;
  completeWithTools?(request: AIToolRequest): Promise<AIResponseItem[]>;
}
export interface MealCaptureCatalog {
  search(query: string, options?: SearchOptions): Promise<{ yours: SearchCandidate[]; database: SearchCandidate[] }>;
  /** Composite personal foods carry partial coverage beyond the FoodRecord's known subtotal. */
  userLibrary?: { getNutritionForQuantity(id: string, quantity: Quantity): Promise<NutrientAggregate | null> };
}
export type MealExtraction = z.infer<typeof schemas.mealExtractionSchema>;
export type ExtractedMealItem = MealExtraction['items'][number];
export type ClarifyingQuestion = MealExtraction['clarifying_questions'][number];
export type Disambiguation = z.infer<typeof schemas.disambiguationSchema>;
export type NutritionLabelExtraction = z.infer<typeof schemas.nutritionLabelExtractionSchema>;
export type MealDraftItem = z.infer<typeof schemas.mealDraftItemSchema>;
export type MealDraftProposal = z.infer<typeof schemas.mealDraftProposalSchema>;
