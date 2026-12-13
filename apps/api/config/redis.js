import Redis from 'ioredis';
import { getEnv } from './env.js';
import { logger } from './logger.js';

let redisClient = null;

export function getRedisClient() {
  const { redisUrl } = getEnv();
  if (!redisUrl) return null;

  if (!redisClient) {
    redisClient = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
    });
    redisClient.on('error', (err) => {
      logger.warn({ err: err.message }, 'Redis client error');
    });
  }
  return redisClient;
}

export async function connectRedis() {
  const client = getRedisClient();
  if (!client) {
    logger.warn('REDIS_URL is not defined. Skipping Redis connection.');
    return null;
  }
  if (client.status === 'wait') {
    await client.connect();
  }
  logger.info('Redis connected successfully');
  return client;
}

export function getRedisStatus() {
  if (!redisClient) return 'not_configured';
  return redisClient.status;
}
