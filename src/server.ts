import type { Server } from 'node:http';
import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { runMigrations } from './db/migrate';
import { closePool } from './db/pool';
import { startOutboxPoller, stopOutboxPoller } from './modules/dispatch/outboxPoller';
import {
  closeDispatchQueues,
  startDispatchWorkers,
  stopDispatchWorkers,
} from './modules/dispatch/queue';
import {
  dispatchOrder,
  expireOffer,
  rebuildRiderOrdersCache,
  triggerWaitingOrdersDispatch,
} from './modules/dispatch/service';
import { startHistoryFlusher, stopHistoryFlusher } from './modules/locations/historyFlusher';
import { startOfflineSweeper, stopOfflineSweeper } from './modules/locations/sweeper';
import { setWakeWaitingOrdersHook } from './modules/orders/service';
import { trackingBroker } from './modules/tracking/broker';
import { closeRedis } from './redis/client';

let shuttingDown = false;

async function shutdown(server: Server, signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'Graceful shutdown initiated');

  const forceExitTimer = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
    logger.info('HTTP server closed');

    await trackingBroker.close();
    logger.info('SSE tracking broker closed');

    stopOutboxPoller();
    stopOfflineSweeper();
    stopHistoryFlusher();
    logger.info('Background intervals cleared');

    await stopDispatchWorkers();
    await closeDispatchQueues();
    logger.info('BullMQ workers and queues closed');

    await closeRedis();
    logger.info('Redis connections closed');

    await closePool();
    logger.info('Postgres pool closed');

    clearTimeout(forceExitTimer);
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during graceful shutdown');
    clearTimeout(forceExitTimer);
    process.exit(1);
  }
}

async function start(): Promise<void> {
  await runMigrations();
  await rebuildRiderOrdersCache();
  await trackingBroker.start();

  setWakeWaitingOrdersHook(async () => {
    await triggerWaitingOrdersDispatch();
  });

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Tomato Dispatch server listening');
  });

  startOutboxPoller(500, 10000);
  startDispatchWorkers({
    onDispatchOrder: async ({ orderId, attempt }) => {
      await dispatchOrder(orderId, attempt);
    },
    onOfferTimeout: async ({ offerId }) => {
      await expireOffer(offerId);
    },
  });
  startOfflineSweeper(5000);
  startHistoryFlusher(10000);

  process.on('SIGTERM', () => {
    void shutdown(server, 'SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown(server, 'SIGINT');
  });
}

start().catch(async (err) => {
  logger.error({ err }, 'Failed to start server');
  await closeRedis();
  await closePool();
  process.exit(1);
});
