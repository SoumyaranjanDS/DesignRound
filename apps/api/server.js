import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createApp } from './src/app.js';
import { getEnv } from './config/env.js';
import { connectDB } from './config/db.js';
import { connectRedis } from './config/redis.js';
import { logger } from './config/logger.js';

const env = getEnv();
const app = createApp();
const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: env.clientOrigin,
    credentials: true,
  },
});

io.on('connection', (socket) => {
  logger.debug({ socketId: socket.id }, 'Socket connected');
  socket.on('ping:sync', (cb) => {
    if (typeof cb === 'function') cb({ serverTime: Date.now() });
  });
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
