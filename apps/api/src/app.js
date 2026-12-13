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
        const err = new Error('CORS origin not allowed');
        err.status = 403;
        return cb(err);
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  // Per-IP HTTP rate limiting (60s rolling window)
  const ipBuckets = new Map();
  const maxHttpPerMin = Number(process.env.HTTP_RATE_LIMIT_PER_MIN || 120);
  app.use('/api', (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let bucket = ipBuckets.get(ip);
    if (!bucket || now - bucket.windowStart > 60_000) {
      bucket = { windowStart: now, count: 0 };
      ipBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    if (bucket.count > maxHttpPerMin) {
      return res.status(429).json({ error: 'Rate limit exceeded. Try again shortly.' });
    }
    return next();
  });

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
    if (err?.status === 403) {
      return res.status(403).json({ error: err.message });
    }
    logger.error({ err: err.message }, 'Unhandled API error');
    return res.status(500).json({ error: 'Internal server error' });
  });

  app.locals.problemBank = resolvedProblems;
  app.locals.sessionStore = resolvedStore;

  return app;
}
