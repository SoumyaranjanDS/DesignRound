import { getEnv } from '../../config/env.js';
import { getLLMClient } from '../../config/llm.js';

const WHISPER_HALLUCINATIONS = new Set([
  'thank you',
  'thank you very much',
  'thanks for watching',
  'thank you for watching',
  'you',
  'bye',
  'goodbye',
  'hmm',
  'um',
  'uh',
  'subtitles by',
]);

const DEFAULT_INTERVIEW_PROMPT =
  'System design engineering interview: microservices, API gateway, load balancer, Redis cache, database sharding, queue, throughput, latency, URL shortener.';

/**
 * Wraps raw 16-bit mono PCM samples into a standard 44-byte RIFF WAV container.
 */
export function pcmToWavBuffer(pcmBuffer, sampleRate = 16000) {
  const dataLen = pcmBuffer.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, pcmBuffer]);
}

/**
 * Computes normalized RMS energy [0..1] for 16-bit PCM WAV data.
 */
export function computeWavRms(wavBuffer) {
  if (!wavBuffer || wavBuffer.length <= 46) return 0;
  const isRiff = wavBuffer.subarray(0, 4).toString('ascii') === 'RIFF';
  const offset = isRiff ? 44 : 0;
  const sampleCount = Math.floor((wavBuffer.length - offset) / 2);
  if (sampleCount <= 0) return 0;

  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = wavBuffer.readInt16LE(offset + i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

function normalizeTranscript(text = '') {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .trim();
}

function normalizeWhisperResponse(response, startT, endT) {
  const segments = Array.isArray(response?.segments) ? response.segments : [];
  if (segments.length > 0) {
    const avgNoSpeech =
      segments.reduce((acc, s) => acc + Number(s.no_speech_prob || 0), 0) / segments.length;
    if (avgNoSpeech > 0.78) {
      return { type: 'speech_final', text: '', words: [], startT, endT };
    }
  }

  const text = (response?.text || '').trim();
  const norm = normalizeTranscript(text);
  const durationMs = Math.max(0, endT - startT);

  if (!norm || (durationMs < 1000 && WHISPER_HALLUCINATIONS.has(norm))) {
    return {
      type: 'speech_final',
      text: '',
      words: [],
      startT,
      endT,
    };
  }

  const rawWords = Array.isArray(response?.words) ? response.words : [];
  const words = rawWords
    .map((item) => ({
      w: String(item.word ?? item.w ?? '').trim(),
      start: Math.round(startT + Number(item.start || 0) * 1000),
      end: Math.round(startT + Number(item.end || 0) * 1000),
    }))
    .filter((w) => w.w.length > 0);

  return {
    type: 'speech_final',
    text,
    words,
    startT,
    endT,
  };
}

const MOCK_STT_SCRIPTS = [
  'Hi, I am a backend engineer working with Node and Redis.',
  'I use look-aside caching in Redis with TTL and singleflight locks.',
  'Under traffic spikes I rely on connection pooling and stateless autoscaling.',
  'What scale of users and requests per second should we support?',
  'We need custom aliases and analytics at about one hundred thousand reads per second.',
  'For the architecture I will place an API gateway, stateless services, Redis cache, and sharded Postgres.',
  'We can store URL mappings in Postgres and serve hot redirects from Redis.',
  'If Redis goes down we fall back to Postgres with circuit breaking and alerts.',
];
let mockSttCursor = 0;

/**
 * Provider interface for Whisper speech-to-text (`groq`, `local`, or `mock`).
 * Real providers always request word-level timestamps.
 */
export function createSttProvider({
  provider = null,
  llmClient = null,
  voiceServiceUrl = null,
  model = null,
  fetchFn = null,
} = {}) {
  const env = getEnv();
  const useMock =
    provider === 'mock' || (!provider && !llmClient && !fetchFn && env.sttMock);
  const resolvedProvider = useMock ? 'mock' : (provider || env.sttProvider || 'groq').toLowerCase();
  const resolvedVoiceUrl = voiceServiceUrl || env.voiceServiceUrl || 'http://localhost:8000';
  const resolvedModel = model || env.sttModel || 'whisper-large-v3-turbo';

  if (resolvedProvider === 'mock') {
    return {
      name: 'mock',
      async transcribe() {
        const text = MOCK_STT_SCRIPTS[mockSttCursor % MOCK_STT_SCRIPTS.length];
        mockSttCursor += 1;
        const tokens = text.split(/\s+/).filter(Boolean);
        const words = tokens.map((word, idx) => ({
          word,
          start: Number((idx * 0.25).toFixed(2)),
          end: Number(((idx + 1) * 0.25).toFixed(2)),
        }));
        return {
          text,
          segments: [{ no_speech_prob: 0.01 }],
          words,
        };
      },
    };
  }

  if (resolvedProvider === 'local') {
    return {
      name: 'local',
      async transcribe({ audioBuffer, mimeType = 'audio/wav', prompt = DEFAULT_INTERVIEW_PROMPT }) {
        const doFetch = fetchFn || globalThis.fetch;
        const form = new FormData();
        const ext = mimeType.includes('webm') ? 'webm' : 'wav';
        form.append('file', new Blob([audioBuffer], { type: mimeType }), `turn.${ext}`);
        form.append('prompt', prompt);
        form.append('word_timestamps', 'true');

        const res = await doFetch(`${resolvedVoiceUrl.replace(/\/$/, '')}/stt`, {
          method: 'POST',
          body: form,
        });
        if (!res.ok) {
          throw new Error(`Local STT failed with status ${res.status}`);
        }
        return res.json();
      },
    };
  }

  return {
    name: 'groq',
    async transcribe({ audioBuffer, mimeType = 'audio/wav', prompt = DEFAULT_INTERVIEW_PROMPT }) {
      const client = llmClient || getLLMClient();
      const ext = mimeType.includes('webm') ? 'webm' : 'wav';
      const file = new File([audioBuffer], `turn.${ext}`, { type: mimeType });

      return client.audio.transcriptions.create({
        file,
        model: resolvedModel,
        language: 'en',
        prompt,
        response_format: 'verbose_json',
        timestamp_granularities: ['word', 'segment'],
      });
    },
  };
}

/**
 * Transcribes candidate audio via configured Whisper STT provider (Groq or local) with
 * word-level timestamps, rejecting near-silent clips and short non-speech hallucinations.
 */
export async function transcribeAudioTurn({
  audioBuffer,
  mimeType = 'audio/wav',
  startT,
  endT,
  minWavRms = 0.0018,
  llmClient = null,
  sttProvider = null,
  provider = null,
  model = null,
}) {
  if (mimeType.includes('wav') && computeWavRms(audioBuffer) < minWavRms) {
    return {
      type: 'speech_final',
      text: '',
      words: [],
      startT,
      endT,
    };
  }

  const activeProvider = sttProvider || createSttProvider({ provider, llmClient, model });
  const raw = await activeProvider.transcribe({
    audioBuffer,
    mimeType,
    prompt: DEFAULT_INTERVIEW_PROMPT,
  });

  return normalizeWhisperResponse(raw, startT, endT);
}
