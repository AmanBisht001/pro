import crypto from 'node:crypto';
import { withTransaction } from '../../db/pool';
import { AppError } from '../../middleware/errorHandler';
import { incrementMetric } from '../../redis/metrics';
import type { OrderRow } from '../orders/mapper';
import { publishOrderEvent } from '../orders/service';
import type { PaymentWebhookPayload } from './schemas';

export type PaymentWebhookResponse =
  | { received: true; duplicate: true }
  | { received: true; duplicate: false; order_id: string; order_status: string };

export async function processPaymentWebhook(
  rawBody: Buffer,
  payload: PaymentWebhookPayload
): Promise<PaymentWebhookResponse> {
  const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');

  const txResult = await withTransaction(async (client) => {
    // Global lock order: lock orders row first to serialize concurrent webhooks for this order.
    const orderResult = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [payload.data.order_id]
    );
    const order = orderResult.rows[0];

    // Check processed_webhooks FIRST for idempotent replay with zero side effects.
    const duplicateCheck = await client.query<{ event_id: string }>(
      'SELECT event_id FROM processed_webhooks WHERE event_id = $1',
      [payload.id]
    );
    if (duplicateCheck.rows.length > 0) {
      incrementMetric('webhooks_deduped');
      return {
        response: { received: true, duplicate: true } as PaymentWebhookResponse,
        publishEvent: null as Record<string, unknown> | null,
      };
    }

    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    // Compare BIGINT amounts safely using BigInt (pg returns BIGINT as string).
    if (payload.data.amount !== BigInt(order.total)) {
      incrementMetric('webhooks_rejected');
      throw new AppError(
        422,
        'AMOUNT_MISMATCH',
        `Webhook amount (${payload.data.amount.toString()}) does not match order total (${String(order.total)})`
      );
    }

    await client.query(
      `INSERT INTO processed_webhooks (event_id, order_id, event_type, payload_hash)
       VALUES ($1, $2, $3, $4)`,
      [payload.id, order.id, payload.type, payloadHash]
    );

    let updatedOrder = order;
    let publishEvent: Record<string, unknown> | null = null;

    if (payload.type === 'payment.succeeded') {
      if (order.status === 'PLACED') {
        const updateRes = await client.query<OrderRow>(
          `UPDATE orders
           SET payment_status = 'PAID',
               paid_at = COALESCE(paid_at, NOW()),
               status = 'ACCEPTED',
               accepted_at = COALESCE(accepted_at, NOW()),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [order.id]
        );
        updatedOrder = updateRes.rows[0];

        await client.query(
          `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, from_status, to_status, metadata)
           VALUES ($1, 'STATUS_CHANGED', NULL, 'system', 'PLACED', 'ACCEPTED', $2::jsonb)`,
          [
            order.id,
            JSON.stringify({
              source: 'payment_webhook',
              event_id: payload.id,
              payment_status: 'PAID',
              amount: payload.data.amount.toString(),
            }),
          ]
        );

        publishEvent = {
          type: 'STATUS_CHANGED',
          order_id: updatedOrder.id,
          from_status: 'PLACED',
          to_status: 'ACCEPTED',
          status: 'ACCEPTED',
          payment_status: 'PAID',
          timestamp: new Date().toISOString(),
        };
      } else {
        const updateRes = await client.query<OrderRow>(
          `UPDATE orders
           SET payment_status = 'PAID',
               paid_at = COALESCE(paid_at, NOW()),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [order.id]
        );
        updatedOrder = updateRes.rows[0];

        publishEvent = {
          type: 'PAYMENT_SUCCEEDED',
          order_id: updatedOrder.id,
          status: updatedOrder.status,
          payment_status: 'PAID',
          timestamp: new Date().toISOString(),
        };
      }
    } else if (payload.type === 'payment.failed' && order.payment_status === 'PENDING') {
      const updateRes = await client.query<OrderRow>(
        `UPDATE orders
         SET payment_status = 'FAILED',
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [order.id]
      );
      updatedOrder = updateRes.rows[0];
    }

    return {
      response: {
        received: true,
        duplicate: false,
        order_id: updatedOrder.id,
        order_status: updatedOrder.status,
      } as PaymentWebhookResponse,
      publishEvent,
    };
  });

  if (txResult.publishEvent && !txResult.response.duplicate) {
    await publishOrderEvent(txResult.response.order_id, txResult.publishEvent);
  }

  return txResult.response;
}
