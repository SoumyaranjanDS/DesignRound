import mongoose from 'mongoose';
import { getEnv } from './env.js';
import { logger } from './logger.js';

export async function connectDB() {
  const { mongoUrl } = getEnv();
  if (!mongoUrl) {
    logger.warn('MONGO_URL is not defined. Skipping MongoDB connection.');
    return false;
  }

  try {
    await mongoose.connect(mongoUrl);
    logger.info('MongoDB connected successfully');
    return true;
  } catch (error) {
    logger.error({ err: error }, 'MongoDB connection failed');
    throw error;
  }
}

export function getMongoStatus() {
  const stateMap = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };
  return stateMap[mongoose.connection.readyState] || 'unknown';
}
