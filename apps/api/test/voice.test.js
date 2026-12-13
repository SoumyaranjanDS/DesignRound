import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { alignDeixis } from '../src/engine/deixis.js';
import { registerInterviewHandlers } from '../src/socket/interviewHandlers.js';
import { createSttProvider, pcmToWavBuffer, transcribeAudioTurn } from '../src/voice/stt.js';
import {
  createSentenceSplitter,
  createTtsProvider,
  resetTtsCircuitForTests,
  synthesizeSentence,
} from '../src/voice/tts.js';

describe('M4 voice STT/TTS/barge-in & M5 deixis alignment', () => {
  it('aligns deictic words with cursor dwells and draw events within +-1000ms', () => {
    const aligned = alignDeixis({
      speechSegment: {
        type: 'speech_final',
        text: 'this handles the writes and that caches reads',
        startT: 10_000,
        endT: 14_000,
        words: [
          { w: 'this', start: 10_200, end: 10_450 },
          { w: 'handles', start: 10_500, end: 10_800 },
          { w: 'the', start: 10_850, end: 10_950 },
          { w: 'writes', start: 11_000, end: 11_400 },
          { w: 'and', start: 11_600, end: 11_800 },
          { w: 'that', start: 12_000, end: 12_250 },
          { w: 'caches', start: 12_300, end: 12_700 },
          { w: 'reads', start: 12_800, end: 13_200 },
        ],
      },
      dwells: [
        { type: 'cursor_dwell', elementId: 'ord1', x: 50, y: 50, startT: 9_800, endT: 11_000 },
      ],
      changeOps: [
        { op: 'add', elementId: 'cache1', kind: 'rectangle', label: 'Redis Cache', t: 12_100 },
      ],
      graph: {
        nodes: [
          { id: 'ord1', kind: 'rectangle', label: 'Order Service' },
          { id: 'cache1', kind: 'rectangle', label: 'Redis Cache' },
        ],
        edges: [],
        notes: [],
      },
    });

    expect(aligned).toBe(
      'this [pointing at: Order Service] handles the writes and that [drew: Redis Cache] caches reads'
    );
  });

  it('transcribeAudioTurn converts Groq Whisper word timestamps and rejects silent/hallucinated clips', async () => {
    // Near-silent WAV rejected before calling Whisper
    const silentWav = pcmToWavBuffer(Buffer.alloc(320));
    expect(silentWav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    const silentRes = await transcribeAudioTurn({
      audioBuffer: silentWav,
      startT: 1000,
      endT: 1500,
      llmClient: { audio: { transcriptions: { create: vi.fn() } } },
    });
    expect(silentRes.text).toBe('');

    // Non-silent PCM with real speech
    const pcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i += 1) pcm.writeInt16LE(4000, i * 2);
    const speechWav = pcmToWavBuffer(pcm);

    const mockClient = {
      audio: {
        transcriptions: {
          create: vi.fn().mockResolvedValue({
            text: 'this handles writes',
            segments: [{ no_speech_prob: 0.05 }],
            words: [
              { word: 'this', start: 0.1, end: 0.3 },
              { word: 'handles', start: 0.4, end: 0.8 },
              { word: 'writes', start: 0.9, end: 1.3 },
            ],
          }),
        },
      },
    };

    const res = await transcribeAudioTurn({
      audioBuffer: speechWav,
      startT: 50_000,
      endT: 52_000,
      llmClient: mockClient,
    });

    expect(res.type).toBe('speech_final');
    expect(res.words[0]).toEqual({ w: 'this', start: 50_100, end: 50_300 });
    expect(res.words[2]).toEqual({ w: 'writes', start: 50_900, end: 51_300 });
    expect(mockClient.audio.transcriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({ timestamp_granularities: ['word', 'segment'] })
    );

    // Local Whisper STT provider behind createSttProvider interface
    const localFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        text: 'local cache layer',
        segments: [{ no_speech_prob: 0.02 }],
        words: [
          { word: 'local', start: 0.1, end: 0.4 },
          { word: 'cache', start: 0.5, end: 0.9 },
        ],
      }),
    });
    const localProvider = createSttProvider({
      provider: 'local',
      voiceServiceUrl: 'http://localhost:8000',
      fetchFn: localFetch,
    });
    const localRes = await transcribeAudioTurn({
      audioBuffer: speechWav,
      startT: 10_000,
      endT: 12_000,
      sttProvider: localProvider,
    });
    expect(localFetch).toHaveBeenCalledTimes(1);
    expect(localRes.text).toBe('local cache layer');
    expect(localRes.words[0]).toEqual({ w: 'local', start: 10_100, end: 10_400 });

    // Short hallucination ("Thank you.") filtered out
    const halluClient = {
      audio: {
        transcriptions: {
          create: vi
            .fn()
            .mockResolvedValue({ text: 'Thank you.', segments: [{ no_speech_prob: 0.1 }] }),
        },
      },
    };
    const halluRes = await transcribeAudioTurn({
      audioBuffer: speechWav,
      startT: 50_000,
      endT: 50_800,
      llmClient: halluClient,
    });
    expect(halluRes.text).toBe('');
  });

  it('sentence splitter emits complete sentences immediately and TTS shows captions without switching to browser TTS', async () => {
    const splitter = createSentenceSplitter();
    expect(splitter.push('Okay, got ')).toEqual([]);
    expect(splitter.push('it. What scale ')).toEqual(['Okay, got it.']);
    expect(splitter.flush()).toEqual(['What scale']);

    resetTtsCircuitForTests();
    const termsErr = new Error('model requires terms acceptance');
    termsErr.status = 400;
    const mockClient = {
      audio: {
        speech: {
          create: vi.fn().mockRejectedValue(termsErr),
        },
      },
    };

    const out = await synthesizeSentence({
      text: 'Okay, got it.',
      llmClient: mockClient,
      retryDelayMs: 5,
    });
    expect(out).toMatchObject({
      fallback: 'captions_only',
      retryable: true,
      text: 'Okay, got it.',
    });

    // Local Kokoro / Piper provider interface
    const kokoroFetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array([82, 73, 70, 70]).buffer,
    });
    const localProvider = createTtsProvider({
      provider: 'local',
      engine: 'kokoro',
      voiceServiceUrl: 'http://localhost:8000',
      fetchFn: kokoroFetch,
    });
    const localOut = await synthesizeSentence({
      text: 'How do you handle hot keys?',
      ttsProvider: localProvider,
    });
    expect(kokoroFetch).toHaveBeenCalledTimes(1);
    expect(localOut.provider).toBe('local:kokoro');
    expect(localOut.audioBase64).toBe(Buffer.from([82, 73, 70, 70]).toString('base64'));
    resetTtsCircuitForTests();
  });

  it('Socket.IO audio:turn aligns deixis, streams TTS, and barge_in aborts stream with interrupted=true', async () => {
    const app = createApp();
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);

    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
      transcriber: async ({ startT, endT }) => ({
        type: 'speech_final',
        text: 'this handles writes',
        startT,
        endT,
        words: [
          { w: 'this', start: startT + 100, end: startT + 300 },
          { w: 'handles', start: startT + 400, end: startT + 700 },
          { w: 'writes', start: startT + 800, end: startT + 1100 },
        ],
      }),
      signalExtractor: async () => ({
        answeredLastQuestion: true,
        midThought: false,
        askedQuestion: null,
        activeThread: 'architecture',
      }),
      evaluator: async () => ({
        covered: [{ id: 'restated_problem', quote: 'this handles writes' }],
        decisions: [],
        factualErrors: [],
        askedQuestion: null,
      }),
      interviewer: async ({ onToken, abortSignal }) => {
        onToken('Okay, ');
        await new Promise((r) => setTimeout(r, 40));
        if (abortSignal?.aborted) return 'Okay,';
        onToken('let us continue for a while longer.');
        return 'Okay, let us continue for a while longer.';
      },
      synthesizer: async ({ text }) => ({
        audioBase64: Buffer.from('wav').toString('base64'),
        mimeType: 'audio/wav',
        text,
      }),
    });

    await new Promise((r) => httpServer.listen(0, r));
    const url = `http://localhost:${httpServer.address().port}`;
    const created = await request(app).post('/api/sessions').send({ problemId: 'url-shortener' });

    const client = ioClient(url, { transports: ['websocket'] });
    const events = [];

    await new Promise((resolve) => {
      client.on('connect', () => {
        client.emit('session:join', {
          sessionId: created.body.sessionId,
          sessionToken: created.body.sessionToken,
        });
      });

      client.on('session:state', () => {
        client.emit('diagram:commit', {
          type: 'diagram_commit',
          t: 1000,
          graph: {
            nodes: [{ id: 'n1', kind: 'rectangle', label: 'Order Service' }],
            edges: [],
            notes: [],
          },
          netDiff: { added: ['n1'], removed: [], updated: [] },
          revisions: [],
        });
        client.emit('cursor:dwell', {
          type: 'cursor_dwell',
          elementId: 'n1',
          x: 100,
          y: 100,
          startT: 1100,
          endT: 2400,
        });
        client.emit('audio:turn', {
          audioBase64: pcmToWavBuffer(Buffer.alloc(320)).toString('base64'),
          mimeType: 'audio/wav',
          startT: 1200,
          endT: 2600,
        });
      });

      client.on('speech:transcript', (p) => events.push({ type: 'speech:transcript', p }));
      client.on('interviewer:token', (p) => {
        events.push({ type: 'interviewer:token', p });
        client.emit('barge_in', { t: Date.now() });
      });
      client.on('interviewer:aborted', (p) => events.push({ type: 'interviewer:aborted', p }));
      client.on('interviewer:done', (p) => {
        events.push({ type: 'interviewer:done', p });
        resolve();
      });
    });

    const speechEvt = events.find((e) => e.type === 'speech:transcript');
    expect(speechEvt.p.alignedText).toBe('this [pointing at: Order Service] handles writes');

    const doneEvt = events.find((e) => e.type === 'interviewer:done');
    expect(doneEvt.p.interrupted).toBe(true);
    expect(doneEvt.p.text).toBe('Okay,');
    expect(events.some((e) => e.type === 'interviewer:aborted')).toBe(true);

    client.close();
    ioServer.close();
    httpServer.close();
  });
});
