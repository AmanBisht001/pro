import Redis, { type RedisOptions } from 'ioredis';
import { env } from '../config/env';
import { logger } from '../config/logger';

function attachErrorLogger(client: Redis, name: string): Redis {
  client.on('error', (err) => {
    logger.error({ err, redisClient: name }, 'Redis client error');
  });
  return client;
}

export function createBullMQConnection(name = 'bullmq-worker'): Redis {
  const options: RedisOptions = {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
  };
  return attachErrorLogger(new Redis(env.REDIS_URL, options), name);
}

// Standard command client for GEO, ZSET, Hash, Set, List, and PING operations.
export const redis = attachErrorLogger(
  new Redis(env.REDIS_URL, {
    lazyConnect: true,
  }),
  'command'
);

// Dedicated BullMQ client (MUST set maxRetriesPerRequest: null).
export const bullmqRedis = createBullMQConnection('bullmq');

// Dedicated Pub/Sub subscriber client for SSE event fan-out.
export const subscriberRedis = attachErrorLogger(
  new Redis(env.REDIS_URL, {
    lazyConnect: true,
  }),
  'subscriber'
);

export async function closeRedis(): Promise<void> {
  const clients: Array<{ name: string; client: Redis }> = [
    { name: 'command', client: redis },
    { name: 'bullmq', client: bullmqRedis },
    { name: 'subscriber', client: subscriberRedis },
  ];

  await Promise.all(
    clients.map(async ({ name, client }) => {
      if (client.status === 'end' || client.status === 'wait') {
        client.disconnect();
        return;
      }
      try {
        await client.quit();
      } catch (err) {
        logger.warn({ err, redisClient: name }, 'Redis quit failed; forcing disconnect');
        client.disconnect();
      }
    })
  );
}
