import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { registerInterviewHandlers } from '../src/socket/interviewHandlers.js';

describe('Session security, REST endpoints, and live Socket.IO interview loop', () => {
  it('enforces sessionToken auth on REST resume and returns public problem fields only', async () => {
    const app = createApp();

    const probs = await request(app).get('/api/problems');
    expect(probs.status).toBe(200);
    expect(probs.body.problems.length).toBeGreaterThanOrEqual(11);
    expect(probs.body.problems[0].hiddenRequirements).toBeUndefined();

    const created = await request(app)
      .post('/api/sessions')
      .send({ problemId: 'url-shortener', durationMin: 30 });
    expect(created.status).toBe(201);
    expect(created.body.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.body.sessionToken.length).toBeGreaterThanOrEqual(32);
    expect(created.body.session.rubric).toBeUndefined();

    // Missing or wrong token rejected
    const noAuth = await request(app).get(`/api/sessions/${created.body.sessionId}`);
    expect(noAuth.status).toBe(401);

    const wrongAuth = await request(app)
      .get(`/api/sessions/${created.body.sessionId}`)
      .set('x-session-token', 'wrong-token-value-1234567890');
    expect(wrongAuth.status).toBe(401);

    // Valid token resumes session
    const valid = await request(app)
      .get(`/api/sessions/${created.body.sessionId}`)
      .set('x-session-token', created.body.sessionToken);
    expect(valid.status).toBe(200);
    expect(valid.body.session.phase).toBe('intro');
    expect(valid.body.session.transcript).toHaveLength(1);
  });

  it('rejects unauthorized socket join and runs call:join -> warmup -> theory -> workspace:open -> session:end', async () => {
    const app = createApp({
      feedbackLlmClient: {
        chat: {
          completions: {
            create: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      overallSummary: 'Solid warmup and structured URL shortener transition.',
                      strengths: ['Clear index tradeoff explanation'],
                      areasToImprove: ['Quantify QPS earlier'],
                      recommendations: ['Walk through write/read paths next'],
                      evidenceQuotes: [{ quote: 'B-tree indexes', context: 'Theory warmup' }],
                    }),
                  },
                },
              ],
            }),
          },
        },
      },
    });
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);

    let turnCount = 0;
    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
      synthesizer: async () => ({
        audioBase64: Buffer.from('RIFFfake').toString('base64'),
        mimeType: 'audio/wav',
        voice: 'troy',
      }),
      signalExtractor: async () => ({
        answeredLastQuestion: true,
        midThought: false,
        askedQuestion: null,
        activeThread: 'theory_warmup',
      }),
      evaluator: async () => ({
        covered: [{ id: 'restated_problem', quote: 'We are designing a bit.ly URL shortener' }],
        decisions: [],
        factualErrors: [],
        askedQuestion: null,
      }),
      interviewer: async ({ directive, onToken }) => {
        turnCount += 1;
        const msg = directive.meta?.openWorkspace
          ? 'Great, let us design a URL shortener together on the whiteboard.'
          : `Question ${turnCount}: tell me about databases and caching.`;
        onToken(msg);
        return msg;
      },
    });

    await new Promise((resolve) => httpServer.listen(0, resolve));
    const port = httpServer.address().port;
    const url = `http://localhost:${port}`;

    const created = await request(app)
      .post('/api/sessions')
      .send({ problemId: 'url-shortener', durationMin: 45 });

    // Unauthorized join
    const badClient = ioClient(url, { transports: ['websocket'] });
    const badErr = await new Promise((resolve) => {
      badClient.on('error', resolve);
      badClient.on('connect', () => {
        badClient.emit('session:join', {
          sessionId: created.body.sessionId,
          sessionToken: 'invalid-token-000000000000000000',
        });
      });
    });
    expect(badErr.message).toContain('Unauthorized');
    badClient.close();

    // Authorized join + call:join + 3 natural warmup turns -> workspace:open -> session:end
    const client = ioClient(url, { transports: ['websocket'] });
    const events = [];

    const endedPayload = await new Promise((resolve) => {
      let step = 0;

      client.on('connect', () => {
        client.emit('session:join', {
          sessionId: created.body.sessionId,
          sessionToken: created.body.sessionToken,
        });
      });

      client.on('session:state', (state) => {
        events.push({ type: 'session:state', state });
        client.emit('call:join', { voiceEnabled: true });
      });

      client.on('interviewer:audio', (payload) => {
        events.push({ type: 'interviewer:audio', payload });
        if (payload.turnId === 'greeting' && step === 0) {
          step = 1;
          client.emit('user:text', {
            type: 'user_text',
            text: 'Hi, I am Alex, a backend engineer with 4 years of experience.',
            t: Date.now(),
          });
        }
      });

      client.on('workspace:open', (payload) => events.push({ type: 'workspace:open', payload }));
      client.on('phase:changed', (payload) => events.push({ type: 'phase:changed', payload }));
      client.on('interviewer:token', (payload) =>
        events.push({ type: 'interviewer:token', payload })
      );

      client.on('interviewer:done', (payload) => {
        events.push({ type: 'interviewer:done', payload });
        if (step === 1) {
          step = 2;
          client.emit('user:text', {
            type: 'user_text',
            text: 'B-tree indexes speed up range lookups at the cost of write amplification.',
            t: Date.now(),
          });
        } else if (step === 2) {
          step = 3;
          client.emit('user:text', {
            type: 'user_text',
            text: 'Consistent hashing avoids shuffling most keys when nodes scale.',
            t: Date.now(),
          });
        } else if (step === 3) {
          step = 4;
          client.emit('session:end', { sessionId: created.body.sessionId });
        }
      });

      client.on('session:ended', (payload) => {
        events.push({ type: 'session:ended', payload });
        resolve(payload);
      });
    });

    expect(
      events.some((e) => e.type === 'interviewer:audio' && e.payload.turnId === 'greeting')
    ).toBe(true);
    expect(events.some((e) => e.type === 'workspace:open')).toBe(true);
    // Verify phase starts cleanly at 'requirements'
    expect(events.find((e) => e.type === 'phase:changed')?.payload.phase).toBe('requirements');

    const doneEvents = events.filter((e) => e.type === 'interviewer:done').map((e) => e.payload);
    expect(doneEvents).toHaveLength(3);
    expect(doneEvents[0].workspaceOpened).toBe(false);
    expect(doneEvents[1].workspaceOpened).toBe(false);
    expect(doneEvents[2].workspaceOpened).toBe(true);
    expect(doneEvents[2].text).toContain('URL shortener');

    expect(endedPayload.detailedFeedback).toBeTruthy();
    expect(typeof endedPayload.detailedFeedback.overallSummary).toBe('string');
    expect(Array.isArray(endedPayload.detailedFeedback.strengths)).toBe(true);
    expect(Array.isArray(endedPayload.detailedFeedback.areasToImprove)).toBe(true);
    expect(Array.isArray(endedPayload.detailedFeedback.recommendations)).toBe(true);
    expect(endedPayload.detailedFeedback.coverage).toBeTruthy();

    client.close();
    ioServer.close();
    httpServer.close();
  });

  it('holds trailing-conjunction turns ("because") and merges continuation speech within 1.5s into one turn', async () => {
    const app = createApp();
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);

    const seenInputs = [];
    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
      turnMergeWindowMs: 1500,
      conjunctionHoldMs: 400,
      transcriber: async ({ startT, endT }) => ({
        type: 'speech_final',
        text:
          startT < 5000 ? 'I added a Redis cache because' : 'viral links overload the database.',
        startT,
        endT,
        words: [],
      }),
      evaluator: async ({ turnRecordText }) => {
        seenInputs.push(turnRecordText);
        return {
          covered: [],
          decisions: [],
          factualErrors: [],
          askedQuestion: null,
          answeredLastQuestion: true,
          midThought: false,
          activeThread: 'caching',
        };
      },
      interviewer: async ({ onToken }) => {
        const msg = 'Makes sense—how would you handle eviction on that cache?';
        onToken(msg);
        return msg;
      },
      synthesizer: async () => null,
    });

    await new Promise((resolve) => httpServer.listen(0, resolve));
    const url = `http://localhost:${httpServer.address().port}`;
    const created = await request(app)
      .post('/api/sessions')
      .send({ problemId: 'url-shortener', durationMin: 45 });

    const client = ioClient(url, { transports: ['websocket'] });
    const fakeWav = Buffer.from('RIFFfake').toString('base64');

    const done = await new Promise((resolve) => {
      client.on('connect', () => {
        client.emit('session:join', {
          sessionId: created.body.sessionId,
          sessionToken: created.body.sessionToken,
        });
      });

      client.on('session:state', () => {
        // Chunk 1 ends with "because"
        client.emit('audio:turn', {
          audioBase64: fakeWav,
          mimeType: 'audio/wav',
          startT: 1000,
          endT: 2500,
        });
        // Continuation chunk 2 arrives 80ms later (< 1.5s)
        setTimeout(() => {
          client.emit('audio:turn', {
            audioBase64: fakeWav,
            mimeType: 'audio/wav',
            startT: 5100,
            endT: 6500,
          });
        }, 80);
      });

      client.on('interviewer:done', resolve);
    });

    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]).toContain(
      'I added a Redis cache because viral links overload the database.'
    );
    expect(done.text).toContain('eviction');

    client.close();
    ioServer.close();
    httpServer.close();
  });
});
