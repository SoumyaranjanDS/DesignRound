import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { runPreflightChecks } from '../src/utils/preflight.js';
import { registerInterviewHandlers } from '../src/socket/interviewHandlers.js';
import { isLikelySpeakerEcho, pcmToWavBuffer, transcribeAudioTurn } from '../src/voice/stt.js';
import { resetAckCacheForTests } from '../src/voice/tts.js';

function makeSpeechWav(samples = 640, amplitude = 5000) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    pcm.writeInt16LE(amplitude, i * 2);
  }
  return pcmToWavBuffer(pcm);
}

describe('Step 5: Reliability (preflight, dedupe, barge-in, phantoms/echo, recovery, timeouts)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetAckCacheForTests();
    process.env.LLM_MOCK = 'true';
    process.env.STT_MOCK = 'true';
    process.env.TTS_MOCK = 'true';
    process.env.LLM_API_KEY = '';
  });

  afterEach(() => {
    resetAckCacheForTests();
    process.env = { ...savedEnv };
  });

  it('GET /api/preflight returns full checks without leaking keys', async () => {
    const app = createApp();
    const res = await request(app).get('/api/preflight');
    expect(res.status).toBe(200);
    expect(res.body.checks.api.ok).toBe(true);
    expect(res.body.checks.llm.ok).toBe(true);
    expect(res.body.checks.stt.provider).toBe('mock');
    expect(res.body.checks.tts.provider).toBe('mock');
    expect(res.body.requiredVoiceOk).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('llmApiKey');

    // Hosted Groq STT reports hosted: true when mock disabled and key configured
    process.env.STT_MOCK = 'false';
    process.env.TTS_MOCK = 'false';
    process.env.STT_PROVIDER = 'groq';
    process.env.TTS_PROVIDER = 'local';
    process.env.LOCAL_TTS_ENGINE = 'kokoro';
    process.env.LLM_API_KEY = 'gsk_test_dummy';

    const localCheck = await runPreflightChecks({
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          ok: true,
          tts: { provider: 'kokoro', ready: true },
          stt: { model: 'small.en', ready: false },
        }),
      }),
    });
    expect(localCheck.checks.stt.hosted).toBe(true);
    expect(localCheck.checks.stt.ok).toBe(true);
    expect(localCheck.checks.tts.ok).toBe(true);
  });

  it('drops short <200ms clips, <1500ms phantom hallucinations, near-silent hallucinations, and speaker echoes', async () => {
    const wav = makeSpeechWav(640, 5000);

    // 1. Short <200ms clip dropped before external STT call
    const providerSpy = vi.fn();
    const tooShort = await transcribeAudioTurn({
      audioBuffer: wav,
      startT: 1000,
      endT: 1120,
      sttProvider: { name: 'mock', transcribe: providerSpy },
    });
    expect(tooShort.text).toBe('');
    expect(tooShort.droppedReason).toBe('too_short');
    expect(providerSpy).not.toHaveBeenCalled();

    // 2. Phantom phrase under 1500ms
    const phantom = await transcribeAudioTurn({
      audioBuffer: wav,
      startT: 1000,
      endT: 2200,
      sttProvider: {
        name: 'groq',
        transcribe: async () => ({ text: 'Thank you.', segments: [{ no_speech_prob: 0.1 }] }),
      },
    });
    expect(phantom.text).toBe('');
    expect(phantom.droppedReason).toBe('phantom');

    // 3. Speaker echo matching interviewer last line
    expect(isLikelySpeakerEcho('What scale are we targeting today', 'What scale are we targeting?')).toBe(
      true
    );
    const echo = await transcribeAudioTurn({
      audioBuffer: wav,
      startT: 1000,
      endT: 3200,
      lastInterviewerLine: 'What scale are we targeting for reads per second?',
      sttProvider: {
        name: 'groq',
        transcribe: async () => ({
          text: 'What scale are we targeting for reads',
          segments: [{ no_speech_prob: 0.05 }],
        }),
      },
    });
    expect(echo.text).toBe('');
    expect(echo.droppedReason).toBe('echo');
  });

  it('enforces hard STT timeout cleanly', async () => {
    const wav = makeSpeechWav(640, 5000);
    await expect(
      transcribeAudioTurn({
        audioBuffer: wav,
        startT: 1000,
        endT: 2500,
        timeoutMs: 40,
        sttProvider: {
          name: 'groq',
          transcribe: () => new Promise(() => {}),
        },
      })
    ).rejects.toThrow(/timed out/i);
  });

  it('dedupes duplicate turnId, recovers from empty STT without dead silence, and aborts on speech:status start', async () => {
    const app = createApp();
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);
    const interviewerMock = vi.fn(async ({ onToken, abortSignal }) => {
      onToken('First chunk. ');
      await new Promise((r) => setTimeout(r, 80));
      if (abortSignal?.aborted) return 'First chunk.';
      onToken('Second chunk finished.');
      return 'First chunk. Second chunk finished.';
    });

    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
      turnMergeWindowMs: 0,
      transcriber: vi
        .fn()
        .mockResolvedValueOnce({ type: 'speech_final', text: '', words: [], startT: 100, endT: 900, droppedReason: 'phantom' })
        .mockResolvedValue({
          type: 'speech_final',
          text: 'We need a URL shortener at high read scale.',
          words: [],
          startT: 2000,
          endT: 4000,
        }),
      interviewer: interviewerMock,
    });

    await new Promise((r) => httpServer.listen(0, r));
    const port = httpServer.address().port;
    const created = await request(app).post('/api/sessions').send({ problemId: 'url-shortener' });
    const { sessionId, sessionToken } = created.body;

    const client = ioClient(`http://127.0.0.1:${port}`);
    try {
      await new Promise((r) => client.on('connect', r));
      await new Promise((r) => {
        client.once('session:state', r);
        client.emit('session:join', { sessionId, sessionToken });
      });

      // 1. Empty real STT -> spoken recovery line + speech:empty
      const emptyDone = new Promise((r) => client.once('interviewer:done', r));
      const emptyEvt = new Promise((r) => client.once('speech:empty', r));
      client.emit('audio:turn', {
        turnId: 'turn-empty-1',
        audioBase64: makeSpeechWav().toString('base64'),
        mimeType: 'audio/wav',
        startT: 100,
        endT: 900,
      });
      const [emptyPayload, doneRecovery] = await Promise.all([emptyEvt, emptyDone]);
      expect(emptyPayload.reason).toBe('phantom');
      expect(doneRecovery.text).toMatch(/didn't catch that/i);

      // 2. Duplicate turnId is ignored & speech:status true aborts active stream
      const abortedPromise = new Promise((r) => client.once('interviewer:aborted', r));
      const donePromise = new Promise((r) => client.once('interviewer:done', r));
      client.once('interviewer:token', () => {
        client.emit('speech:status', { speaking: true });
      });

      const dupPayload = {
        turnId: 'turn-dup-1',
        audioBase64: makeSpeechWav().toString('base64'),
        mimeType: 'audio/wav',
        startT: 2000,
        endT: 4000,
      };
      client.emit('audio:turn', dupPayload);
      client.emit('audio:turn', dupPayload);

      const [, doneAborted] = await Promise.all([abortedPromise, donePromise]);
      expect(doneAborted.interrupted).toBe(true);
      expect(interviewerMock).toHaveBeenCalledTimes(1);
    } finally {
      client.close();
      httpServer.close();
    }
  });
});
