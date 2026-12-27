import { logger } from '../../config/logger';
import { pool, withTransaction } from '../../db/pool';
import { enqueueDispatchOrder } from './queue';

interface OutboxRow {
  id: string;
  event_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
}

let pollTimer: NodeJS.Timeout | null = null;
let reconcileTimer: NodeJS.Timeout | null = null;
let pollInFlight = false;
let reconcileInFlight = false;

export async function pollOutboxOnce(limit = 50): Promise<number> {
  return withTransaction(async (client) => {
    const result = await client.query<OutboxRow>(
      `SELECT id, event_type, aggregate_id, payload
       FROM outbox_events
       WHERE published_at IS NULL
       ORDER BY id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [limit]
    );

    if (result.rows.length === 0) {
      return 0;
    }

    const publishedIds: string[] = [];
    for (const row of result.rows) {
      if (row.event_type === 'ORDER_READY') {
        const orderId =
          typeof row.payload?.order_id === 'string' ? row.payload.order_id : row.aggregate_id;
        // Hyphenated deterministic jobId (NO colons).
        await enqueueDispatchOrder(orderId, {
          attempt: 0,
          jobId: `dispatch-${orderId}-${row.id}`,
        });
      }
      publishedIds.push(row.id);
    }

    await client.query(
      `UPDATE outbox_events
       SET published_at = NOW(),
           attempts = attempts + 1
       WHERE id = ANY($1::bigint[])`,
      [publishedIds]
    );

    return publishedIds.length;
  });
}

export async function reconcileWaitingOrders(limit = 20): Promise<number> {
  const result = await pool.query<{ id: string; ready_at: Date | string }>(
    `SELECT o.id, o.ready_at
     FROM orders o
     WHERE o.status = 'READY'
       AND o.assigned_rider_id IS NULL
       AND o.ready_at < NOW() - interval '10 seconds'
       AND o.ready_at > NOW() - interval '15 minutes'
       AND NOT EXISTS (
         SELECT 1
         FROM dispatch_offers d
         WHERE d.order_id = o.id
           AND d.status = 'PENDING'
           AND d.expires_at > NOW()
       )
     ORDER BY o.ready_at ASC
     LIMIT $1`,
    [limit]
  );

  const nowMs = Date.now();
  const minuteBucket = Math.floor(nowMs / 60000);
  for (const row of result.rows) {
    const readyAtMs = new Date(row.ready_at).getTime();
    const attempt = Math.max(0, Math.floor((nowMs - readyAtMs) / 20000));
    await enqueueDispatchOrder(row.id, {
      attempt,
      jobId: `dispatch-reconcile-${row.id}-${minuteBucket}`,
    });
  }

  return result.rows.length;
}

export function startOutboxPoller(pollIntervalMs = 500, reconcileIntervalMs = 10000): void {
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      if (pollInFlight) {
        return;
      }
      pollInFlight = true;
      pollOutboxOnce(50)
        .catch((err) => {
          logger.error({ err }, 'Outbox poll failed');
        })
        .finally(() => {
          pollInFlight = false;
        });
    }, pollIntervalMs);
    pollTimer.unref();
  }

  if (!reconcileTimer) {
    reconcileTimer = setInterval(() => {
      if (reconcileInFlight) {
        return;
      }
      reconcileInFlight = true;
      reconcileWaitingOrders(20)
        .catch((err) => {
          logger.error({ err }, 'Dispatch reconciliation sweep failed');
        })
        .finally(() => {
          reconcileInFlight = false;
        });
    }, reconcileIntervalMs);
    reconcileTimer.unref();
  }
}

export function stopOutboxPoller(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
}
