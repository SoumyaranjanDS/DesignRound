import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { getEnv } from '../config/env.js';
import { getMongoStatus } from '../config/db.js';
import { getRedisStatus } from '../config/redis.js';
import { getModel } from '../config/llm.js';
import { loadProblemBank } from './problems/problemBank.js';
import { createSessionStore } from './sessions/sessionStore.js';
import { createApiRouter } from './routes/apiRoutes.js';
import { logger } from '../config/logger.js';

export function createApp({
  problemBank = null,
  sessionStore = null,
  feedbackLlmClient = null,
} = {}) {
  const env = getEnv();
  const app = express();

  const resolvedProblems = problemBank || loadProblemBank();
  const resolvedStore =
    sessionStore || createSessionStore({ problemBank: resolvedProblems, feedbackLlmClient });

  const allowedOrigins = new Set(
    String(env.clientOrigin || 'http://localhost:5173')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );

  app.use(
    cors({
      origin(origin, cb) {
        // Allow server-to-server / supertest (no Origin header) or configured client origins
        if (!origin || allowedOrigins.has(origin)) {
          return cb(null, true);
        }
        return cb(new Error('CORS origin not allowed'));
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'api',
      mongo: getMongoStatus(),
      redis: getRedisStatus(),
      llm: {
        baseUrl: env.llmBaseUrl,
        model: getModel('fast'),
        configured: Boolean(env.llmApiKey),
      },
    });
  });

  app.get('/api', (_req, res) => {
    res.json({ message: 'DesignRound API ready' });
  });

  const apiRouter = createApiRouter({
    problemBank: resolvedProblems,
    sessionStore: resolvedStore,
  });
  app.use('/api', apiRouter);
  app.use('/', apiRouter);

  app.use((err, _req, res, _next) => {
    logger.error({ err: err.message }, 'Unhandled API error');
    res.status(500).json({ error: 'Internal server error' });
  });

  app.locals.problemBank = resolvedProblems;
  app.locals.sessionStore = resolvedStore;

  return app;
}
