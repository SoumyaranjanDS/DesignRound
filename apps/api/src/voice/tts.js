import { getEnv } from '../../config/env.js';
import { getLLMClient } from '../../config/llm.js';
import { logger } from '../../config/logger.js';

/**
 * Splits streaming tokens into speakable sentences on punctuation boundaries
 * (. ! ?) so TTS can start on sentence 1 before the full reply finishes.
 */
export function createSentenceSplitter() {
  let buffer = '';

  function push(chunk = '') {
    buffer += chunk;
    const ready = [];
    const regex = /^([\s\S]*?[.!?])(?:\s+|$)/;

    let match = regex.exec(buffer);
    while (match) {
      const sentence = match[1].trim();
      if (sentence) ready.push(sentence);
      buffer = buffer.slice(match[0].length);
      match = regex.exec(buffer);
    }
    return ready;
  }

  function flush() {
    const rest = buffer.trim();
    buffer = '';
    return rest ? [rest] : [];
  }

  return { push, flush };
}

/**
 * TTS provider interface supporting:
 * - `local`: services/voice `/tts` using Kokoro (default) or Piper
 * - `groq`: Groq Orpheus (`canopylabs/orpheus-v1-english`)
 */
export function createTtsProvider({
  provider = null,
  engine = null,
  voice = null,
  voiceServiceUrl = null,
  llmClient = null,
  fetchFn = null,
} = {}) {
  const env = getEnv();
  const resolvedProvider = (
    provider ||
    (llmClient ? 'groq' : env.ttsProvider) ||
    'local'
  ).toLowerCase();
  const resolvedEngine = (engine || env.localTtsEngine || 'kokoro').toLowerCase();
  const resolvedVoiceUrl = (
    voiceServiceUrl ||
    env.voiceServiceUrl ||
    'http://localhost:8000'
  ).replace(/\/$/, '');

  if (resolvedProvider === 'groq') {
    const chosenVoice = voice || env.ttsVoice || 'troy';
    return {
      name: 'groq',
      voice: chosenVoice,
      async synthesize({ text, signal = null }) {
        const client = llmClient || getLLMClient();
        const res = await client.audio.speech.create(
          {
            model: 'canopylabs/orpheus-v1-english',
            voice: chosenVoice,
            input: text.slice(0, 200),
            response_format: 'wav',
          },
          signal ? { signal } : undefined
        );
        const arrayBuf = await res.arrayBuffer();
        return {
          audioBase64: Buffer.from(arrayBuf).toString('base64'),
          mimeType: 'audio/wav',
          voice: chosenVoice,
          provider: 'groq',
        };
      },
    };
  }

  const chosenVoice = voice || env.ttsVoice || 'am_adam';
  return {
    name: `local:${resolvedEngine}`,
    voice: chosenVoice,
    async synthesize({ text, signal = null }) {
      const doFetch = fetchFn || globalThis.fetch;
      const timeoutSig =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(6000)
          : null;
      const combinedSignal =
        signal && timeoutSig && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, timeoutSig])
          : signal || timeoutSig || undefined;

      const res = await doFetch(`${resolvedVoiceUrl}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          voice: chosenVoice,
          provider: resolvedEngine,
        }),
        signal: combinedSignal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        const err = new Error(`Local TTS (${resolvedEngine}) failed (${res.status}): ${detail}`);
        err.status = res.status;
        throw err;
      }
      const arrayBuf = await res.arrayBuffer();
      return {
        audioBase64: Buffer.from(arrayBuf).toString('base64'),
        mimeType: 'audio/wav',
        voice: chosenVoice,
        provider: `local:${resolvedEngine}`,
      };
    },
  };
}

export function resetTtsCircuitForTests() {
  // Retained as a no-op for test compatibility; voice circuit never degrades to speechSynthesis.
}

/**
 * Synthesizes a single sentence via the configured TTS provider (retaining the exact same
 * voice throughout the session). Never falls back to browser speechSynthesis; on failure
 * after retries, returns `{ fallback: 'captions_only', retryable: true, text }` so the UI
 * shows live captions and can retry the exact same voice.
 */
export async function synthesizeSentence({
  text,
  voice = null,
  llmClient = null,
  ttsProvider = null,
  provider = null,
  engine = null,
  signal = null,
  maxAttempts = 2,
  retryDelayMs = 350,
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return null;

  const activeProvider = ttsProvider || createTtsProvider({ provider, engine, voice, llmClient });

  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) break;
    try {
      const out = await activeProvider.synthesize({ text: cleanText, signal });
      return {
        ...out,
        text: cleanText,
      };
    } catch (err) {
      lastErr = err;
      if (err?.name === 'AbortError' || signal?.aborted) {
        return {
          fallback: 'captions_only',
          retryable: false,
          reason: 'aborted',
          voice: activeProvider.voice,
          text: cleanText,
        };
      }
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
      }
    }
  }

  logger.warn(
    { err: lastErr?.message, provider: activeProvider.name, voice: activeProvider.voice },
    'TTS synthesis failed; showing captions cleanly without switching voice'
  );

  return {
    fallback: 'captions_only',
    retryable: true,
    reason: lastErr?.message || 'tts_unavailable',
    voice: activeProvider.voice,
    provider: activeProvider.name,
    text: cleanText,
  };
}
