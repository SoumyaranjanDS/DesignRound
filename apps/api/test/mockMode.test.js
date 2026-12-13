import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createSessionState } from '../src/engine/sessionState.js';
import {
  EvaluatorOutputSchema,
  TurnSignalsSchema,
  evaluateCandidateTurn,
  extractTurnSignals,
} from '../src/llm/evaluator.js';
import { DetailedFeedbackSchema, generateDetailedFeedback } from '../src/llm/feedbackGenerator.js';
import { generateInterviewerReply } from '../src/llm/interviewer.js';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { registerInterviewHandlers } from '../src/socket/interviewHandlers.js';
import { pcmToWavBuffer, transcribeAudioTurn } from '../src/voice/stt.js';
import { synthesizeSentence } from '../src/voice/tts.js';

const problem = loadProblemBank().getById('url-shortener');

describe('Step 0: Full end-to-end mock mode (LLM_MOCK, STT_MOCK, TTS_MOCK)', () => {
  const savedEnv = {};

  beforeEach(() => {
    for (const k of [
      'LLM_MOCK',
      'STT_MOCK',
      'TTS_MOCK',
      'LLM_API_KEY',
      'STT_PROVIDER',
      'TTS_PROVIDER',
    ]) {
      savedEnv[k] = process.env[k];
    }
    process.env.LLM_MOCK = 'true';
    process.env.STT_MOCK = 'true';
    process.env.TTS_MOCK = 'true';
    process.env.LLM_API_KEY = '';
    delete process.env.STT_PROVIDER;
    delete process.env.TTS_PROVIDER;
  });

  afterEach(() => {
    for (const [k, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = val;
      }
    }
  });

  it('returns schema-valid responses for signals, rubric, reply, feedback, STT, and TTS with zero external calls', async () => {
    const sessionState = createSessionState({ sessionId: 'mock-unit', problem });

    const signals = await extractTurnSignals({
      turnRecordText: 'Speech: "I am a backend engineer working with Node and Redis."',
      openQuestion: sessionState.openQuestion,
      flowStage: 'warmup_intro',
      sessionState,
    });
    expect(() => TurnSignalsSchema.parse(signals)).not.toThrow();

    const evalRes = await evaluateCandidateTurn({
      turnRecordText: 'Speech: "We need custom aliases and 100M links per day."',
      phaseItems: [{ id: 'scale_stated', description: 'Traffic / DAU / QPS scale clarified' }],
      expectedComponents: problem.expectedComponents,
      flowStage: 'design',
      sessionState,
    });
    expect(() => EvaluatorOutputSchema.parse(evalRes)).not.toThrow();
    expect(evalRes.covered.length).toBeGreaterThan(0);

    const streamed = [];
    const reply = await generateInterviewerReply({
      directive: {
        intent: 'ask_missing_rubric',
        targetItem: 'scale_stated',
        constraints: ['Ask about scale'],
      },
      sessionState,
      problem,
      onToken: (tok) => streamed.push(tok),
    });
    expect(reply.length).toBeGreaterThan(10);
    expect(streamed.join('')).toBe(reply);

    const pcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i += 1) pcm.writeInt16LE(4000, i * 2);
    const wavBuf = pcmToWavBuffer(pcm);
    const stt = await transcribeAudioTurn({ audioBuffer: wavBuf, startT: 1000, endT: 2500 });
    expect(stt.text.length).toBeGreaterThan(5);
    expect(stt.words.length).toBeGreaterThan(2);

    const tts = await synthesizeSentence({ text: 'Hello, ready to begin?' });
    expect(tts.provider).toBe('mock');
    expect(tts.mimeType).toBe('audio/wav');
    expect(Buffer.from(tts.audioBase64, 'base64').subarray(0, 4).toString('ascii')).toBe('RIFF');

    sessionState.transcript.push({ role: 'candidate', text: 'I use Redis caching.', t: 2000 });
    const feedback = await generateDetailedFeedback({ sessionState, problem });
    expect(() => DetailedFeedbackSchema.parse(feedback)).not.toThrow();
    expect(sessionState.tokenUsage.totalTokens).toBe(0);
  });

  it('runs a full interview end to end via Socket.IO & REST using zero external tokens', async () => {
    const app = createApp();
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);

    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
      turnMergeWindowMs: 0,
      conjunctionHoldMs: 0,
    });

    await new Promise((resolve) => httpServer.listen(0, resolve));
    const port = httpServer.address().port;

    const createRes = await request(httpServer)
      .post('/api/sessions')
      .send({ problemId: 'url-shortener', durationMin: 45 });
    expect(createRes.status).toBe(201);
    const { sessionId, sessionToken } = createRes.body;

    const socket = ioClient(`http://127.0.0.1:${port}`);
    const events = [];

    try {
      await new Promise((resolve) => socket.on('connect', resolve));
      const statePromise = new Promise((resolve) => socket.once('session:state', resolve));
      socket.emit('session:join', { sessionId, sessionToken });
      await statePromise;

      socket.on('workspace:open', (p) => events.push({ type: 'workspace:open', ...p }));
      socket.on('interviewer:audio', (p) => events.push({ type: 'audio', provider: p.provider }));

      // Voice greeting via call:join
      const greetingAudioPromise = new Promise((resolve) =>
        socket.once('interviewer:audio', resolve)
      );
      socket.emit('call:join', { voiceEnabled: true });
      const greetingAudio = await greetingAudioPromise;
      expect(greetingAudio.provider).toBe('mock');

      const pcm = Buffer.alloc(640);
      for (let i = 0; i < 320; i += 1) pcm.writeInt16LE(4000, i * 2);
      const wavBase64 = pcmToWavBuffer(pcm).toString('base64');

      // 3 mocked voice turns: warmup_intro -> theory_warmup -> workspace:open
      for (let i = 0; i < 3; i += 1) {
        const donePromise = new Promise((resolve) => socket.once('interviewer:done', resolve));
        socket.emit('audio:turn', {
          audioBase64: wavBase64,
          mimeType: 'audio/wav',
          startT: 1000 + i * 5000,
          endT: 3000 + i * 5000,
        });
        const done = await donePromise;
        events.push({ type: 'done', phase: done.phase, open: done.workspaceOpened });
        expect(done.text.length).toBeGreaterThan(5);
        expect(done.tokenUsage.totalTokens).toBe(0);
      }

      // Design text turn (clarifying question) + design explanation
      for (const txt of [
        'What traffic scale and custom features should we support?',
        'We will use Redis cache, stateless API servers, and sharded Postgres.',
      ]) {
        const donePromise = new Promise((resolve) => socket.once('interviewer:done', resolve));
        socket.emit('user:text', {
          type: 'user_text',
          text: txt,
          t: Date.now(),
          voiceEnabled: true,
        });
        const done = await donePromise;
        expect(done.tokenUsage.totalTokens).toBe(0);
      }

      const endedPromise = new Promise((resolve) => socket.once('session:ended', resolve));
      socket.emit('session:end', { sessionId });
      const ended = await endedPromise;

      expect(ended.session.ended).toBe(true);
      expect(ended.session.workspaceOpened).toBe(true);
      expect(ended.session.tokenUsage.totalTokens).toBe(0);
      expect(() => DetailedFeedbackSchema.parse(ended.detailedFeedback)).not.toThrow();
      expect(events.some((e) => e.type === 'workspace:open')).toBe(true);
    } finally {
      socket.disconnect();
      ioServer.close();
      httpServer.close();
    }
  });
});
