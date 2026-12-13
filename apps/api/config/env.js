import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Load workspace root .env first if present, then local apps/api/.env
dotenv.config({ path: resolve(__dirname, '../../../.env') });
dotenv.config({ path: resolve(__dirname, '../.env') });

const defaultModel = process.env.LLM_MODEL || 'qwen/qwen3.8-27b';

export function getEnv() {
  const model = process.env.LLM_MODEL || 'qwen/qwen3.8-27b';
  return {
    port: Number(process.env.PORT || 5000),
    clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
    mongoUrl: process.env.MONGO_URL || process.env.MONGO_URI || '',
    redisUrl: process.env.REDIS_URL || '',
    jwtSecret: process.env.JWT_SECRET || '',
    llmBaseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
    llmApiKey: process.env.LLM_API_KEY || '',
    llmModel: model,
    llmMock: String(process.env.LLM_MOCK || '').toLowerCase() === 'true',
    fallbackModel: process.env.FALLBACK_LLM_MODEL || 'openai/gpt-oss-20b',
    fastModel: process.env.FAST_MODEL || model,
    smartModel: process.env.SMART_MODEL || model,
    voiceServiceUrl: process.env.VOICE_SERVICE_URL || 'http://localhost:8000',
    ttsProvider: (process.env.TTS_PROVIDER || 'local').toLowerCase(),
    ttsMock:
      String(process.env.TTS_MOCK || '').toLowerCase() === 'true' ||
      (process.env.TTS_PROVIDER || '').toLowerCase() === 'mock',
    localTtsEngine: (process.env.LOCAL_TTS_ENGINE || 'kokoro').toLowerCase(),
    ttsVoice: process.env.TTS_VOICE || '',
    sttProvider: (process.env.STT_PROVIDER || 'groq').toLowerCase(),
    sttMock:
      String(process.env.STT_MOCK || '').toLowerCase() === 'true' ||
      (process.env.STT_PROVIDER || '').toLowerCase() === 'mock',
    sttModel: process.env.STT_MODEL || 'whisper-large-v3-turbo',
    endpointSilenceMs: Number(process.env.ENDPOINT_SILENCE_MS || 900),
    sessionTokenCap: Number(process.env.SESSION_TOKEN_CAP || 200_000),
  };
}

export const env = {
  ...getEnv(),
  llmModel: defaultModel,
};
