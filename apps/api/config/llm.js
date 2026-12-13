import OpenAI from 'openai';
import { getEnv } from './env.js';

let cachedClient = null;
let cachedKey = '';
let cachedBaseUrl = '';

/**
 * Returns an OpenAI-compatible client configured for Groq (or any OpenAI-compatible endpoint).
 */
export function getLLMClient() {
  const { llmApiKey, llmBaseUrl } = getEnv();
  if (!llmApiKey) {
    throw new Error('LLM_API_KEY is not configured');
  }

  if (!cachedClient || cachedKey !== llmApiKey || cachedBaseUrl !== llmBaseUrl) {
    cachedClient = new OpenAI({
      apiKey: llmApiKey,
      baseURL: llmBaseUrl,
      maxRetries: 0,
    });
    cachedKey = llmApiKey;
    cachedBaseUrl = llmBaseUrl;
  }

  return cachedClient;
}

/**
 * Resolves the model ID for 'fast' or 'smart' tier.
 * Defaults to a single shared Qwen model (LLM_MODEL) via Groq.
 */
export function getModel(tier = 'fast') {
  const { fastModel, smartModel, llmModel } = getEnv();
  if (tier === 'smart') return smartModel || llmModel;
  return fastModel || llmModel;
}

export function getFallbackModel() {
  const { fallbackModel, llmModel } = getEnv();
  return fallbackModel && fallbackModel !== llmModel ? fallbackModel : null;
}

export function getFallbackModels() {
  const { fallbackModel, llmModel } = getEnv();
  const list = [fallbackModel, 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'].filter(Boolean);
  return [...new Set(list)].filter((m) => m !== llmModel);
}
