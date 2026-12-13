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

let orpheusUnavailableReason = null;

export function resetTtsCircuitForTests() {
  orpheusUnavailableReason = null;
}

/**
 * Synthesizes a single sentence via Groq Orpheus TTS (`canopylabs/orpheus-v1-english`).
 * Falls back cleanly to `{ fallback: 'browser_tts', text }` if Orpheus terms aren't
 * accepted yet or rate limits occur.
 */
export async function synthesizeSentence({
  text,
  voice = 'troy',
  llmClient = null,
  signal = null,
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return null;

  if (orpheusUnavailableReason) {
    return { fallback: 'browser_tts', reason: orpheusUnavailableReason, text: cleanText };
  }

  try {
    const client = llmClient || getLLMClient();
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await client.audio.speech.create(
          {
            model: 'canopylabs/orpheus-v1-english',
            voice,
            input: cleanText.slice(0, 200),
            response_format: 'wav',
          },
          signal ? { signal } : undefined
        );

        const arrayBuf = await res.arrayBuffer();
        const audioBase64 = Buffer.from(arrayBuf).toString('base64');
        return {
          audioBase64,
          mimeType: 'audio/wav',
          text: cleanText,
        };
      } catch (err) {
        lastErr = err;
        if (err?.status === 429 && attempt === 0 && !signal?.aborted) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    const msg = err?.message || '';
    if (err?.status === 400 && msg.includes('terms')) {
      orpheusUnavailableReason = 'terms_not_accepted';
      logger.warn('Groq Orpheus TTS requires terms acceptance; using browser TTS fallback');
    } else if (err?.name !== 'AbortError') {
      logger.warn(
        { err: msg, status: err?.status },
        'Orpheus TTS failed; falling back to browser TTS'
      );
    }
    return { fallback: 'browser_tts', reason: msg || 'tts_error', text: cleanText };
  }
}
