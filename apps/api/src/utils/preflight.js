import { getEnv } from '../../config/env.js';
import { getMongoStatus } from '../../config/db.js';
import { getRedisStatus } from '../../config/redis.js';
import { getModel } from '../../config/llm.js';

/**
 * Runs non-destructive preflight checks for API, databases, LLM configuration,
 * voice service readiness, STT provider, and configured TTS engine.
 */
export async function runPreflightChecks({ fetchFn = null } = {}) {
  const env = getEnv();
  const doFetch = fetchFn || globalThis.fetch;

  const mongoStatus = getMongoStatus();
  const redisStatus = getRedisStatus();
  const fastModel = getModel('fast');
  const smartModel = getModel('smart');

  const sttProvider = env.sttMock ? 'mock' : (env.sttProvider || 'groq').toLowerCase();
  const ttsProvider = env.ttsMock ? 'mock' : (env.ttsProvider || 'local').toLowerCase();
  const localTtsEngine = (env.localTtsEngine || 'kokoro').toLowerCase();

  let voiceHealth = null;
  let voiceError = null;
  if (typeof doFetch === 'function') {
    try {
      const timeoutSig =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(2500)
          : undefined;
      const res = await doFetch(`${env.voiceServiceUrl.replace(/\/$/, '')}/health`, {
        signal: timeoutSig,
      });
      if (res.ok) {
        voiceHealth = await res.json();
      } else {
        voiceError = `HTTP ${res.status}`;
      }
    } catch (err) {
      voiceError = err?.message || 'unreachable';
    }
  } else {
    voiceError = 'fetch_unavailable';
  }

  const llmOk = env.llmMock || Boolean(env.llmApiKey);
  const voiceRequired =
    (sttProvider === 'local' || ttsProvider === 'local') && !env.sttMock && !env.ttsMock;
  const voiceReachable = Boolean(voiceHealth?.ok);

  const sttOk =
    sttProvider === 'mock' ||
    (sttProvider === 'groq' && Boolean(env.llmApiKey)) ||
    (sttProvider === 'local' && Boolean(voiceHealth?.stt?.ready ?? voiceReachable));

  const ttsOk =
    ttsProvider === 'mock' ||
    (ttsProvider === 'groq' && Boolean(env.llmApiKey)) ||
    (ttsProvider === 'local' &&
      Boolean(voiceHealth?.tts?.ready ?? voiceReachable) &&
      (!voiceHealth?.tts?.provider || voiceHealth.tts.provider === localTtsEngine));

  const checks = {
    api: {
      ok: true,
      detail: 'API reachable',
    },
    mongo: {
      ok: mongoStatus === 'connected',
      status: mongoStatus,
      detail:
        mongoStatus === 'connected'
          ? 'Connected'
          : env.mongoUrl
            ? `Status: ${mongoStatus}`
            : 'MONGO_URL not set',
    },
    redis: {
      ok: redisStatus === 'ready',
      status: redisStatus,
      detail:
        redisStatus === 'ready'
          ? 'Connected (TTL active)'
          : env.redisUrl
            ? `Status: ${redisStatus} (memory fallback dev-only)`
            : 'REDIS_URL not set (memory fallback dev-only)',
    },
    llm: {
      ok: llmOk,
      mock: Boolean(env.llmMock),
      fastModel,
      smartModel,
      detail: env.llmMock
        ? 'Mock LLM mode active (0 quota)'
        : env.llmApiKey
          ? `Key set (${fastModel} / ${smartModel})`
          : 'LLM_API_KEY missing',
    },
    voiceService: {
      ok: voiceReachable || (!voiceRequired && (env.sttMock || env.ttsMock)),
      reachable: voiceReachable,
      url: env.voiceServiceUrl,
      detail: voiceReachable
        ? `Ready (${voiceHealth?.tts?.provider || 'tts'}, ${voiceHealth?.stt?.model || 'stt'})`
        : voiceError || 'Not running',
      raw: voiceHealth,
    },
    stt: {
      ok: sttOk,
      provider: sttProvider,
      hosted: sttProvider === 'groq',
      detail:
        sttProvider === 'mock'
          ? 'Mock STT active'
          : sttProvider === 'groq'
            ? env.llmApiKey
              ? `Groq Whisper (${env.sttModel})`
              : 'Groq Whisper missing LLM_API_KEY'
            : voiceHealth?.stt?.ready
              ? `Local Whisper ready (${voiceHealth.stt.model || 'whisper'})`
              : voiceHealth?.stt?.error || 'Local Whisper unavailable',
    },
    tts: {
      ok: ttsOk,
      provider: ttsProvider,
      engine: ttsProvider === 'local' ? localTtsEngine : ttsProvider,
      voice: env.ttsVoice,
      detail:
        ttsProvider === 'mock'
          ? 'Mock TTS active'
          : ttsProvider === 'groq'
            ? env.llmApiKey
              ? `Groq Orpheus (${env.ttsVoice})`
              : 'Groq TTS missing LLM_API_KEY'
            : ttsOk
              ? `${localTtsEngine} installed & warm (${env.ttsVoice})`
              : voiceHealth?.tts?.error || `${localTtsEngine} not ready on voice service`,
    },
  };

  const requiredTextOk = checks.api.ok && checks.llm.ok;
  const requiredVoiceOk = requiredTextOk && checks.stt.ok && checks.tts.ok;

  return {
    ok: requiredVoiceOk,
    requiredTextOk,
    requiredVoiceOk,
    sttProvider,
    ttsProvider,
    localTtsEngine,
    llmMock: Boolean(env.llmMock),
    sttMock: Boolean(env.sttMock),
    ttsMock: Boolean(env.ttsMock),
    checks,
  };
}
