import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { getEnv } from '../apps/api/config/env.js';
import { getModel } from '../apps/api/config/llm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../apps/api/.env') });

async function probeJson(url, timeoutMs = 2500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, data: await res.json() };
  } catch (err) {
    return { ok: false, error: err?.message || 'unreachable' };
  }
}

async function main() {
  const env = getEnv();
  const apiUrl = `http://127.0.0.1:${env.port}`;
  const voiceUrl = env.voiceServiceUrl.replace(/\/$/, '');

  const [apiPreflight, apiHealth, voiceHealth] = await Promise.all([
    probeJson(`${apiUrl}/api/preflight`),
    probeJson(`${apiUrl}/health`),
    probeJson(`${voiceUrl}/health`),
  ]);

  const rows = [];
  if (apiPreflight.ok && apiPreflight.data?.checks) {
    const c = apiPreflight.data.checks;
    rows.push(['API Server', true, `${apiUrl} (${c.api.detail})`]);
    rows.push(['MongoDB', c.mongo.ok, c.mongo.detail]);
    rows.push(['Redis', c.redis.ok, c.redis.detail]);
    rows.push(['LLM Config', c.llm.ok, c.llm.detail]);
    rows.push(['Voice Service', c.voiceService.ok, c.voiceService.detail]);
    rows.push(['STT Provider', c.stt.ok, c.stt.detail]);
    rows.push(['TTS Engine', c.tts.ok, c.tts.detail]);
  } else {
    rows.push(['API Server', apiHealth.ok, apiHealth.ok ? apiUrl : `Not running (${apiHealth.error})`]);
    rows.push(['MongoDB Config', Boolean(env.mongoUrl), env.mongoUrl ? 'MONGO_URL set' : 'MONGO_URL missing']);
    rows.push([
      'Redis Config',
      Boolean(env.redisUrl),
      env.redisUrl ? 'REDIS_URL set' : 'REDIS_URL not set (memory fallback dev-only)',
    ]);
    rows.push([
      'LLM Config',
      env.llmMock || Boolean(env.llmApiKey),
      env.llmMock
        ? 'LLM_MOCK=true'
        : env.llmApiKey
          ? `${getModel('fast')} / ${getModel('smart')}`
          : 'LLM_API_KEY missing',
    ]);
    rows.push([
      'Voice Service',
      voiceHealth.ok,
      voiceHealth.ok
        ? `Ready (TTS=${voiceHealth.data?.tts?.provider}, STT=${voiceHealth.data?.stt?.model})`
        : `Not running (${voiceHealth.error})`,
    ]);
    rows.push([
      'STT Provider',
      env.sttMock || (env.sttProvider === 'groq' ? Boolean(env.llmApiKey) : Boolean(voiceHealth.data?.stt?.ready)),
      env.sttMock ? 'mock' : `${env.sttProvider} (${env.sttModel})`,
    ]);
    rows.push([
      'TTS Engine',
      env.ttsMock ||
        (env.ttsProvider === 'groq'
          ? Boolean(env.llmApiKey)
          : Boolean(voiceHealth.data?.tts?.ready)),
      env.ttsMock ? 'mock' : `${env.ttsProvider}:${env.localTtsEngine} (${env.ttsVoice})`,
    ]);
  }

  console.log('\nDesignRound Doctor Preflight\n');
  for (const [name, ok, detail] of rows) {
    const tag = ok ? 'PASS' : 'FAIL';
    console.log(`  [${tag}] ${name.padEnd(16)} ${detail}`);
  }
  console.log('');

  const criticalFailed = rows.some(([name, ok]) =>
    ['LLM Config', 'LLM Config'].includes(name) && !ok
  );
  process.exitCode = criticalFailed ? 1 : 0;
}

main().catch((err) => {
  console.error('Doctor check crashed:', err.message);
  process.exit(1);
});
