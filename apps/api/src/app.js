import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { getEnv } from '../config/env.js';
import { getMongoStatus } from '../config/db.js';
import { getRedisStatus } from '../config/redis.js';
import { getModel } from '../config/llm.js';

export function createApp() {
  const env = getEnv();
  const app = express();

  app.use(
    cors({
      origin: env.clientOrigin,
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

  return app;
}
