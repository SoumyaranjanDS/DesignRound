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

  it('rejects unauthorized socket join and runs user:text -> evaluator -> director -> streaming interviewer + workspace:open', async () => {
    const app = createApp();
    const httpServer = createServer(app);
    const ioServer = new Server(httpServer);

    registerInterviewHandlers(ioServer, {
      problemBank: app.locals.problemBank,
      sessionStore: app.locals.sessionStore,
      silenceCheckIntervalMs: 0,
      evaluator: async () => ({
        covered: [{ id: 'restated_problem', quote: 'We are designing a bit.ly URL shortener' }],
        decisions: [],
        factualErrors: [],
        askedQuestion: null,
      }),
      interviewer: async ({ onToken }) => {
        const msg =
          'Great framing. Let us start with requirements—what scale are you designing for?';
        onToken('Great framing. ');
        onToken('Let us start with requirements—what scale are you designing for?');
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

    // Authorized join + user:text turn
    const client = ioClient(url, { transports: ['websocket'] });
    const events = [];

    await new Promise((resolve) => {
      client.on('connect', () => {
        client.emit('session:join', {
          sessionId: created.body.sessionId,
          sessionToken: created.body.sessionToken,
        });
      });

      client.on('session:state', (state) => {
        events.push({ type: 'session:state', state });
        client.emit('user:text', {
          type: 'user_text',
          text: 'We are designing a bit.ly URL shortener.',
          t: Date.now(),
        });
      });

      client.on('workspace:open', (payload) => events.push({ type: 'workspace:open', payload }));
      client.on('phase:changed', (payload) => events.push({ type: 'phase:changed', payload }));
      client.on('interviewer:token', (payload) =>
        events.push({ type: 'interviewer:token', payload })
      );
      client.on('interviewer:done', (payload) => {
        events.push({ type: 'interviewer:done', payload });
        resolve();
      });
    });

    expect(events.some((e) => e.type === 'workspace:open')).toBe(true);
    expect(events.find((e) => e.type === 'phase:changed')?.payload.phase).toBe('requirements');
    const done = events.find((e) => e.type === 'interviewer:done')?.payload;
    expect(done.workspaceOpened).toBe(true);
    expect(done.text).toContain('requirements');

    client.close();
    ioServer.close();
    httpServer.close();
  });
});
