import { Queue, Worker, type JobsOptions } from 'bullmq';
import { logger } from '../../config/logger';
import { bullmqRedis, createBullMQConnection } from '../../redis/client';
import { QUEUE_NAMES } from '../../redis/keys';

export interface DispatchOrderJobData {
  orderId: string;
  attempt: number;
}

export interface OfferTimeoutJobData {
  offerId: string;
}

const DEFAULT_JOB_OPTIONS: JobsOptions = {
  removeOnComplete: { count: 1000, age: 60 },
  removeOnFail: { count: 1000, age: 3600 },
};

export const dispatchOrderQueue = new Queue<DispatchOrderJobData>(QUEUE_NAMES.dispatchOrder, {
  connection: bullmqRedis,
  defaultJobOptions: DEFAULT_JOB_OPTIONS,
});

export const offerTimeoutQueue = new Queue<OfferTimeoutJobData>(QUEUE_NAMES.offerTimeout, {
  connection: bullmqRedis,
  defaultJobOptions: DEFAULT_JOB_OPTIONS,
});

export async function enqueueDispatchOrder(
  orderId: string,
  options: { attempt?: number; delayMs?: number; jobId?: string } = {}
): Promise<void> {
  const attempt = options.attempt ?? 0;
  // Never use ':' in BullMQ jobId strings (use '-' only).
  const jobId =
    options.jobId ?? `dispatch-${orderId}-${attempt}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;

  await dispatchOrderQueue.add(
    QUEUE_NAMES.dispatchOrder,
    { orderId, attempt },
    {
      jobId,
      delay: options.delayMs && options.delayMs > 0 ? options.delayMs : undefined,
      removeOnComplete: { count: 1000, age: 60 },
    }
  );
}

export async function enqueueOfferTimeout(offerId: string, delayMs: number): Promise<void> {
  // Never use ':' in BullMQ jobId strings (use '-' only).
  await offerTimeoutQueue.add(
    QUEUE_NAMES.offerTimeout,
    { offerId },
    {
      jobId: `timeout-${offerId}`,
      delay: Math.max(0, delayMs),
      removeOnComplete: { count: 1000, age: 60 },
    }
  );
}

let dispatchWorker: Worker<DispatchOrderJobData> | null = null;
let timeoutWorker: Worker<OfferTimeoutJobData> | null = null;
let dispatchWorkerConn: ReturnType<typeof createBullMQConnection> | null = null;
let timeoutWorkerConn: ReturnType<typeof createBullMQConnection> | null = null;

export function startDispatchWorkers(handlers: {
  onDispatchOrder: (data: DispatchOrderJobData) => Promise<void>;
  onOfferTimeout: (data: OfferTimeoutJobData) => Promise<void>;
}): void {
  if (!dispatchWorker) {
    dispatchWorkerConn = createBullMQConnection('bullmq-dispatch-worker');
    dispatchWorker = new Worker<DispatchOrderJobData>(
      QUEUE_NAMES.dispatchOrder,
      async (job) => {
        await handlers.onDispatchOrder(job.data);
      },
      {
        connection: dispatchWorkerConn,
        concurrency: 15,
      }
    );
    dispatchWorker.on('failed', (job, err) => {
      logger.error({ err, jobId: job?.id, data: job?.data }, 'dispatch-order job failed');
    });
  }

  if (!timeoutWorker) {
    timeoutWorkerConn = createBullMQConnection('bullmq-timeout-worker');
    timeoutWorker = new Worker<OfferTimeoutJobData>(
      QUEUE_NAMES.offerTimeout,
      async (job) => {
        await handlers.onOfferTimeout(job.data);
      },
      {
        connection: timeoutWorkerConn,
        concurrency: 15,
      }
    );
    timeoutWorker.on('failed', (job, err) => {
      logger.error({ err, jobId: job?.id, data: job?.data }, 'offer-timeout job failed');
    });
  }
}

export async function stopDispatchWorkers(): Promise<void> {
  const closers: Array<Promise<unknown>> = [];
  if (dispatchWorker) {
    closers.push(dispatchWorker.close());
    dispatchWorker = null;
  }
  if (timeoutWorker) {
    closers.push(timeoutWorker.close());
    timeoutWorker = null;
  }
  await Promise.all(closers);

  const conns = [dispatchWorkerConn, timeoutWorkerConn].filter(Boolean);
  dispatchWorkerConn = null;
  timeoutWorkerConn = null;
  await Promise.all(
    conns.map(async (conn) => {
      if (!conn) return;
      if (conn.status === 'end' || conn.status === 'wait') {
        conn.disconnect();
        return;
      }
      try {
        await conn.quit();
      } catch {
        conn.disconnect();
      }
    })
  );
}

export async function closeDispatchQueues(): Promise<void> {
  await Promise.all([dispatchOrderQueue.close(), offerTimeoutQueue.close()]);
}
