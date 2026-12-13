/**
 * Strips any <think>...</think> reasoning blocks (including unclosed trailing <think>)
 * from Qwen model outputs so internal reasoning never leaks to JSON parsers or UI.
 */
export function stripThinkingTags(text = '') {
  if (!text) return '';
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Stateful streaming filter that drops <think>...</think> blocks across chunk boundaries.
 */
export function createThinkTagStreamFilter() {
  let buffer = '';
  let inThink = false;

  function push(chunk = '') {
    buffer += chunk;
    let out = '';

    while (buffer.length > 0) {
      if (inThink) {
        const endIdx = buffer.toLowerCase().indexOf('</think>');
        if (endIdx === -1) {
          // Keep last 7 chars in case </think> spans chunk boundary
          buffer = buffer.slice(-7);
          break;
        }
        buffer = buffer.slice(endIdx + 8);
        inThink = false;
      } else {
        const startIdx = buffer.toLowerCase().indexOf('<think>');
        if (startIdx === -1) {
          // Hold back potential partial "<think" prefix at tail
          const lastLt = buffer.lastIndexOf('<');
          if (lastLt !== -1 && buffer.length - lastLt < 7) {
            out += buffer.slice(0, lastLt);
            buffer = buffer.slice(lastLt);
          } else {
            out += buffer;
            buffer = '';
          }
          break;
        }
        out += buffer.slice(0, startIdx);
        buffer = buffer.slice(startIdx + 7);
        inThink = true;
      }
    }

    return out;
  }

  function flush() {
    if (inThink) {
      buffer = '';
      inThink = false;
      return '';
    }
    const rem = buffer;
    buffer = '';
    return rem;
  }

  return { push, flush };
}

function isRetryableError(err) {
  const status = err?.status ?? err?.response?.status;
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    err?.name === 'AbortError' ||
    err?.code === 'ETIMEDOUT' ||
    err?.code === 'ECONNRESET'
  );
}

/**
 * Runs an async LLM call with timeout + exponential backoff on 429 / transient errors.
 */
export async function callWithRetryAndTimeout(
  fn,
  { timeoutMs = 8000, maxRetries = 2, baseDelayMs = 400, externalSignal = null } = {}
) {
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (externalSignal?.aborted) {
      const abortErr = new Error('Aborted by caller');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const result = await fn(controller.signal);
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      return result;
    } catch (err) {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      lastError = err;
      if (externalSignal?.aborted || attempt >= maxRetries || !isRetryableError(err)) {
        throw err;
      }
      const delay = baseDelayMs * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

export function recordTokenUsage(sessionState, usage) {
  if (!sessionState?.tokenUsage || !usage) return;
  const prompt = Number(usage.prompt_tokens || 0);
  const completion = Number(usage.completion_tokens || 0);
  const total = Number(usage.total_tokens || prompt + completion);

  sessionState.tokenUsage.promptTokens += prompt;
  sessionState.tokenUsage.completionTokens += completion;
  sessionState.tokenUsage.totalTokens += total;
}

export function isOverTokenCap(sessionState) {
  if (!sessionState?.tokenUsage) return false;
  return sessionState.tokenUsage.totalTokens >= sessionState.tokenUsage.cap;
}
