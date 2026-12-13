import { logger } from '../../config/logger.js';

const DEFAULT_TPM_LIMIT = 8000;
const DEFAULT_TPD_LIMIT = 200_000;
const ONE_MINUTE_MS = 60_000;

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return v;
  }
  return null;
}

function parseDurationToMs(raw) {
  if (!raw) return 0;
  const str = String(raw);
  let ms = 0;
  const minMatch = /(\d+(?:\.\d+)?)m/.exec(str);
  const secMatch = /(\d+(?:\.\d+)?)s/.exec(str);
  const msMatch = /(\d+(?:\.\d+)?)ms/.exec(str);
  if (msMatch && !str.includes('m') && !str.includes('s')) {
    return Number(msMatch[1]) || 0;
  }
  if (minMatch) ms += Number(minMatch[1]) * 60_000;
  if (secMatch) ms += Number(secMatch[1]) * 1000;
  if (msMatch) ms += Number(msMatch[1]);
  return Math.round(ms);
}

export function extractReasoningTokens(usage) {
  if (!usage) return 0;
  return Number(
    usage?.completion_tokens_details?.reasoning_tokens ??
      usage?.reasoning_tokens ??
      0
  );
}

/**
 * Tracks per-model per-minute and per-day token budgets from Groq response headers & usage,
 * gates low-priority calls when headroom is low, and records blocked/rate-limited models.
 */
export function createTokenBudgeter({
  defaultTpmLimit = DEFAULT_TPM_LIMIT,
  defaultTpdLimit = DEFAULT_TPD_LIMIT,
} = {}) {
  const models = new Map();

  function getEntry(model) {
    const key = model || 'default';
    if (!models.has(key)) {
      models.set(key, {
        limitTokens: defaultTpmLimit,
        remainingTokens: defaultTpmLimit,
        limitRequests: 1000,
        remainingRequests: 1000,
        resetTokensMs: 0,
        tokensToday: 0,
        dayKey: new Date().toISOString().slice(0, 10),
        minuteEvents: [],
        blockedUntil: 0,
        blockedReason: null,
        lastUpdatedAt: 0,
      });
    }
    const entry = models.get(key);
    const today = new Date().toISOString().slice(0, 10);
    if (entry.dayKey !== today) {
      entry.dayKey = today;
      entry.tokensToday = 0;
    }
    const cutoff = Date.now() - ONE_MINUTE_MS;
    while (entry.minuteEvents.length > 0 && entry.minuteEvents[0].t < cutoff) {
      entry.minuteEvents.shift();
    }
    return entry;
  }

  function recordRateLimitHeaders(model, headers, now = Date.now()) {
    if (!headers) return;
    const entry = getEntry(model);
    const limitTokens = Number(readHeader(headers, 'x-ratelimit-limit-tokens'));
    const remTokens = Number(readHeader(headers, 'x-ratelimit-remaining-tokens'));
    const limitReqs = Number(readHeader(headers, 'x-ratelimit-limit-requests'));
    const remReqs = Number(readHeader(headers, 'x-ratelimit-remaining-requests'));
    const resetTokens = readHeader(headers, 'x-ratelimit-reset-tokens');

    if (Number.isFinite(limitTokens) && limitTokens > 0) entry.limitTokens = limitTokens;
    if (Number.isFinite(remTokens) && remTokens >= 0) entry.remainingTokens = remTokens;
    if (Number.isFinite(limitReqs) && limitReqs > 0) entry.limitRequests = limitReqs;
    if (Number.isFinite(remReqs) && remReqs >= 0) entry.remainingRequests = remReqs;
    if (resetTokens) entry.resetTokensMs = parseDurationToMs(resetTokens);
    entry.lastUpdatedAt = now;
  }

  function recordUsage(model, usage, now = Date.now()) {
    if (!usage) return;
    const entry = getEntry(model);
    const prompt = Number(usage.prompt_tokens || 0);
    const completion = Number(usage.completion_tokens || 0);
    const total = Number(usage.total_tokens || prompt + completion);
    if (total > 0) {
      entry.minuteEvents.push({ t: now, tokens: total });
      entry.tokensToday += total;
    }
    entry.lastUpdatedAt = now;
  }

  function markBlocked(model, reason, cooldownMs = 60_000) {
    const entry = getEntry(model);
    entry.blockedUntil = Date.now() + cooldownMs;
    entry.blockedReason = reason;
  }

  function isAvailable(model) {
    const entry = getEntry(model);
    return Date.now() >= entry.blockedUntil;
  }

  function getSnapshot(model) {
    const entry = getEntry(model);
    const tokensThisMinute = entry.minuteEvents.reduce((sum, ev) => sum + ev.tokens, 0);
    const headerStale = entry.lastUpdatedAt === 0 || Date.now() - entry.lastUpdatedAt > ONE_MINUTE_MS;
    const effectiveRemainingMin = headerStale
      ? Math.max(0, entry.limitTokens - tokensThisMinute)
      : entry.remainingTokens;

    return {
      model,
      limitTokensPerMin: entry.limitTokens,
      remainingTokensPerMin: effectiveRemainingMin,
      tokensThisMinute,
      tokensToday: entry.tokensToday,
      remainingDailyEstimate: Math.max(0, defaultTpdLimit - entry.tokensToday),
      blockedUntil: entry.blockedUntil,
      blockedReason: entry.blockedReason,
    };
  }

  /**
   * Protects the primary spoken reply when per-minute or daily headroom gets tight.
   */
  function canRunLowPriorityWork(model) {
    if (!isAvailable(model)) return false;
    const snap = getSnapshot(model);
    if (snap.remainingTokensPerMin < Math.max(1500, snap.limitTokensPerMin * 0.2)) {
      return false;
    }
    if (snap.tokensThisMinute > snap.limitTokensPerMin * 0.8) {
      return false;
    }
    if (snap.tokensToday > defaultTpdLimit * 0.85) {
      return false;
    }
    return true;
  }

  async function runChatCompletion({ client, params, signal, callType = 'llm' }) {
    const callPromise = client.chat.completions.create(params, signal ? { signal } : undefined);

    let data;
    if (callPromise && typeof callPromise.withResponse === 'function') {
      const wrapped = await callPromise.withResponse();
      data = wrapped.data;
      recordRateLimitHeaders(params.model, wrapped.response?.headers);
    } else {
      data = await callPromise;
    }

    if (data?.usage) {
      recordUsage(params.model, data.usage);
      logger.debug(
        {
          callType,
          model: params.model,
          ...getSnapshot(params.model),
        },
        'Token budgeter recorded LLM call'
      );
    }

    return data;
  }

  function reset() {
    models.clear();
  }

  return {
    recordRateLimitHeaders,
    recordUsage,
    markBlocked,
    isAvailable,
    getSnapshot,
    canRunLowPriorityWork,
    runChatCompletion,
    reset,
  };
}

export const tokenBudgeter = createTokenBudgeter();

export function canRunLowPriorityWork(model) {
  return tokenBudgeter.canRunLowPriorityWork(model);
}

export function resetTokenBudgeterForTests() {
  tokenBudgeter.reset();
}
