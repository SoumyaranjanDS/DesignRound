import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createApp } from './src/app.js';
import { getEnv } from './config/env.js';
import { connectDB } from './config/db.js';
import { connectRedis } from './config/redis.js';
import { logger } from './config/logger.js';
import { registerInterviewHandlers } from './src/socket/interviewHandlers.js';

const env = getEnv();
const app = createApp();
const httpServer = createServer(app);

const allowedOrigins = String(env.clientOrigin || 'http://localhost:5173')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const io = new Server(httpServer, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  },
});

registerInterviewHandlers(io, {
  problemBank: app.locals.problemBank,
  sessionStore: app.locals.sessionStore,
});

async function start() {
  try {
    await connectDB();
  } catch {
    process.exit(1);
  }

  try {
    const pubClient = await connectRedis();
    if (pubClient) {
      const subClient = pubClient.duplicate();
      await subClient.connect();
      io.adapter(createAdapter(pubClient, subClient));
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Continuing without Redis adapter');
  }

  httpServer.listen(env.port, () => {
    logger.info({ port: env.port }, `API server listening on http://localhost:${env.port}`);
  });
}

start();
