import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { registerInterviewHandlers } from '../src/socket/interviewHandlers.js';
import { pcmToWavBuffer } from '../src/voice/stt.js';
import { ACK_PHRASES, getAckClip, prewarmAckClips, resetAckCacheForTests } from '../src/voice/tts.js';

describe('Step 2: Latency timings, async rubric off critical path, ack cache, and 600ms continuation', () => {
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

  it('prewarms and caches immediate acknowledgement phrases without calling TTS twice', async () => {
    let calls = 0;
    const synth = async (text) => {
      calls += 1;
      return {
        audioBase64: Buffer.from(`wav:${text}`).toString('base64'),
        mimeType: 'audio/wav',
        voice: 'mock',
        provider: 'mock',
      };
    };

    await prewarmAckClips({ synthesizeFn: synth });
    expect(calls).toBe(ACK_PHRASES.length);

    const clip = await getAckClip({ index: 1, synthesizeFn: synth });
    expect(clip.isAck).toBe(true);
    expect(calls).toBe(ACK_PHRASES.length);
  });

  it('records full per-stage turn timings and updates firstAudioPlayedT on playback:started', async () => {
    const app = createApp();
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);

    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
      turnMergeWindowMs: 0,
      conjunctionHoldMs: 50,
    });

    await new Promise((resolve) => httpServer.listen(0, resolve));
    const port = httpServer.address().port;

    const createRes = await request(httpServer)
      .post('/api/sessions')
      .send({ problemId: 'url-shortener', durationMin: 45 });
    const { sessionId, sessionToken } = createRes.body;

    const socket = ioClient(`http://127.0.0.1:${port}`);
    try {
      await new Promise((resolve) => socket.on('connect', resolve));
      const joined = new Promise((resolve) => socket.once('session:state', resolve));
      socket.emit('session:join', { sessionId, sessionToken });
      await joined;

      const pcm = Buffer.alloc(640);
      for (let i = 0; i < 320; i += 1) pcm.writeInt16LE(4000, i * 2);
      const wavBase64 = pcmToWavBuffer(pcm).toString('base64');

      // Advance into design stage with 3 turns
      for (let i = 0; i < 3; i += 1) {
        const doneP = new Promise((resolve) => socket.once('interviewer:done', resolve));
        socket.emit('audio:turn', {
          audioBase64: wavBase64,
          mimeType: 'audio/wav',
          startT: 1000 + i * 4000,
          endT: 2500 + i * 4000,
        });
        await doneP;
      }

      // Turn 4 is in design stage (rubric runs off critical path while signals drive Director)
      const doneDesignP = new Promise((resolve) => socket.once('interviewer:done', resolve));
      socket.emit('audio:turn', {
        audioBase64: wavBase64,
        mimeType: 'audio/wav',
        startT: 15_000,
        endT: 17_000,
      });
      const done = await doneDesignP;

      expect(done.timings).toBeTruthy();
      expect(typeof done.timings.endOfSpeechT).toBe('number');
      expect(typeof done.timings.sttDoneT).toBe('number');
      expect(typeof done.timings.signalsDoneT).toBe('number');
      expect(typeof done.timings.firstReplyTokenT).toBe('number');
      expect(typeof done.timings.firstTtsReadyT).toBe('number');
      expect(done.timings.sttDoneT).toBeGreaterThanOrEqual(done.timings.endOfSpeechT);
      expect(done.timings.signalsDoneT).toBeGreaterThanOrEqual(done.timings.sttDoneT);

      const timingsUpdatedP = new Promise((resolve) => socket.once('turn:timings', resolve));
      const playedAt = Date.now();
      socket.emit('playback:started', { seq: 0, playedAt });
      const updatedTimings = await timingsUpdatedP;
      expect(updatedTimings.firstAudioPlayedT).toBe(playedAt);
    } finally {
      socket.disconnect();
      ioServer.close();
      httpServer.close();
    }
  });
});
