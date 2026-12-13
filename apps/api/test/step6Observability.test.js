import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { io as ioClient } from 'socket.io-client';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createSessionState } from '../src/engine/sessionState.js';
import { replayNaturalDirector } from '../src/engine/replayHarness.js';
import { generateDetailedFeedback } from '../src/llm/feedbackGenerator.js';
import { loadProblemBank } from '../src/problems/problemBank.js';
import { registerInterviewHandlers } from '../src/socket/interviewHandlers.js';

const problemBank = loadProblemBank();
const problem = problemBank.getById('url-shortener');

describe('Step 6: Observability (turn logs, session export, replayability, evidenceQuote verification)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.LLM_MOCK = 'true';
    process.env.STT_MOCK = 'true';
    process.env.TTS_MOCK = 'true';
    process.env.LLM_API_KEY = '';
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('drops hallucinated evidenceQuotes that do not appear in transcript or diagram labels', async () => {
    const state = createSessionState({ sessionId: 'obs-1', problem });
    state.transcript.push({
      role: 'candidate',
      text: 'We use a Redis cache in front of PostgreSQL for fast reads.',
      t: 1000,
    });
    state.graph = {
      nodes: [{ id: 'n1', kind: 'rectangle', label: 'Redis Cache' }],
      edges: [],
      notes: [],
    };

    const mockLlm = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    overallSummary: 'Solid caching choices.',
                    strengths: ['Used Redis for hot reads.'],
                    areasToImprove: ['Add multi-region failover details.'],
                    recommendations: ['Quantify TTL invalidation.'],
                    evidenceQuotes: [
                      {
                        quote: 'Redis cache in front of PostgreSQL',
                        context: 'Read optimization',
                      },
                      {
                        quote: 'Multi-datacenter Paxos consensus protocol',
                        context: 'Hallucinated quote',
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }),
        },
      },
    };

    const report = await generateDetailedFeedback({
      sessionState: state,
      problem,
      llmClient: mockLlm,
    });

    expect(report.evidenceQuotes).toHaveLength(1);
    expect(report.evidenceQuotes[0].quote).toBe('Redis cache in front of PostgreSQL');
  });

  it('emits turn:log, persists exported session JSON, and replays exported events through replayNaturalDirector', async () => {
    const app = createApp();
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);

    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
    });

    await new Promise((r) => httpServer.listen(0, r));
    const port = httpServer.address().port;

    const created = await request(app).post('/api/sessions').send({ problemId: 'url-shortener' });
    const { sessionId, sessionToken } = created.body;

    const client = ioClient(`http://127.0.0.1:${port}`, {
      auth: { sessionId, sessionToken },
    });

    try {
      await new Promise((r) => client.on('connect', r));
      await new Promise((r) => {
        client.once('session:state', r);
        client.emit('session:join', { sessionId, sessionToken });
      });

      const turnLogPromise = new Promise((r) => client.once('turn:log', r));
      const donePromise = new Promise((r) => client.once('interviewer:done', r));
      client.emit('user:text', {
        type: 'user_text',
        text: 'Hi, I build distributed storage services in Go and Node.',
        t: Date.now(),
      });
      const [turnLog] = await Promise.all([turnLogPromise, donePromise]);

      expect(turnLog.transcript).toContain('distributed storage');
      expect(turnLog.signals).toBeDefined();
      expect(turnLog.floorState).toBe('thinking_pause');
      expect(turnLog.action).toBeTruthy();
      expect(turnLog.directive).toBeDefined();
      expect(turnLog.timings).toBeDefined();

      const endedPromise = new Promise((r) => client.once('session:ended', r));
      client.emit('session:end', { sessionId });
      const ended = await endedPromise;

      expect(ended.sessionLog).toBeDefined();
      expect(ended.sessionLog.turnLogs.length).toBeGreaterThanOrEqual(1);
      expect(ended.sessionLog.events.length).toBeGreaterThanOrEqual(1);

      const exportRes = await request(app)
        .get(`/api/sessions/${sessionId}/export`)
        .set('x-session-token', sessionToken);
      expect(exportRes.status).toBe(200);
      expect(exportRes.body.sessionId).toBe(sessionId);

      // Replay exported events directly through replayNaturalDirector
      const replayed = await replayNaturalDirector({
        problem,
        startedAt: exportRes.body.startedAt,
        events: exportRes.body.events,
      });
      expect(replayed.directives.length).toBeGreaterThanOrEqual(1);
    } finally {
      client.close();
      httpServer.close();
    }
  });
});
