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

function buildMockWavBase64(durationMs = 140, sampleRate = 24000) {
  const sampleCount = Math.max(240, Math.floor((sampleRate * durationMs) / 1000));
  const dataLen = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  return buf.toString('base64');
}

/**
 * TTS provider interface supporting:
 * - `local`: services/voice `/tts` using Kokoro (default) or Piper
 * - `groq`: Groq Orpheus (`canopylabs/orpheus-v1-english`)
 * - `mock`: zero-quota canned WAV response for offline/UI testing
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
  const useMock =
    provider === 'mock' ||
    (!provider && !engine && !llmClient && !fetchFn && env.ttsMock);
  const resolvedProvider = useMock
    ? 'mock'
    : (provider || (llmClient ? 'groq' : env.ttsProvider) || 'local').toLowerCase();
  const resolvedEngine = (engine || env.localTtsEngine || 'kokoro').toLowerCase();
  const resolvedVoiceUrl = (
    voiceServiceUrl ||
    env.voiceServiceUrl ||
    'http://localhost:8000'
  ).replace(/\/$/, '');

  if (resolvedProvider === 'mock') {
    const chosenVoice = voice || 'mock';
    return {
      name: 'mock',
      voice: chosenVoice,
      async synthesize() {
        return {
          audioBase64: buildMockWavBase64(),
          mimeType: 'audio/wav',
          voice: chosenVoice,
          provider: 'mock',
        };
      },
    };
  }

  if (resolvedProvider === 'groq') {
    const chosenVoice = voice || env.ttsVoice || 'troy';
    return {
      name: 'groq',
      voice: chosenVoice,
      async synthesize({ text, signal = null }) {
        const client = llmClient || getLLMClient();
        const timeoutSig =
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(8000)
            : null;
        const combinedSignal =
          signal && timeoutSig && typeof AbortSignal.any === 'function'
            ? AbortSignal.any([signal, timeoutSig])
            : signal || timeoutSig || undefined;
        const res = await client.audio.speech.create(
          {
            model: 'canopylabs/orpheus-v1-english',
            voice: chosenVoice,
            input: text.slice(0, 200),
            response_format: 'wav',
          },
          combinedSignal ? { signal: combinedSignal } : undefined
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

export const ACK_PHRASES = ['Mm-hm.', 'Okay.', 'Right.'];
const ackCache = new Map();

export function resetAckCacheForTests() {
  ackCache.clear();
}

/**
 * Pre-renders short acknowledgement clips (`Mm-hm.`, `Okay.`, `Right.`) once per TTS engine.
 */
export async function prewarmAckClips({ synthesizeFn = null } = {}) {
  const synth =
    synthesizeFn ||
    ((text) => synthesizeSentence({ text, maxAttempts: 1 }));
  const env = getEnv();
  const keyPrefix = env.ttsMock ? 'mock' : `${env.ttsProvider}:${env.localTtsEngine}`;

  for (const phrase of ACK_PHRASES) {
    const key = `${keyPrefix}:${phrase}`;
    if (ackCache.has(key)) continue;
    try {
      const clip = await synth(phrase);
      if (clip?.audioBase64) {
        ackCache.set(key, clip);
      }
    } catch {
      // ignore warmup errors cleanly
    }
  }
}

export async function getAckClip({ index = 0, synthesizeFn = null } = {}) {
  const phrase = ACK_PHRASES[Math.abs(Number(index) || 0) % ACK_PHRASES.length];
  const env = getEnv();
  const keyPrefix = env.ttsMock ? 'mock' : `${env.ttsProvider}:${env.localTtsEngine}`;
  const key = `${keyPrefix}:${phrase}`;

  if (ackCache.has(key)) {
    return { ...ackCache.get(key), isAck: true };
  }

  const synth =
    synthesizeFn ||
    ((text) => synthesizeSentence({ text, maxAttempts: 1 }));
  try {
    const clip = await synth(phrase);
    if (clip?.audioBase64) {
      ackCache.set(key, clip);
      return { ...clip, isAck: true };
    }
  } catch {
    // ignore ack synthesis failure
  }
  return null;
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
