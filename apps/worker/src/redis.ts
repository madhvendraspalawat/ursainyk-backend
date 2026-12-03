import IORedis from 'ioredis';

/** BullMQ requires maxRetriesPerRequest: null on its connections. */
export function createRedis(redisUrl: string): IORedis {
  return new IORedis(redisUrl, { maxRetriesPerRequest: null });
}
