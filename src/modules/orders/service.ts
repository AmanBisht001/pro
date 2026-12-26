import crypto from 'node:crypto';
import { logger } from '../../config/logger';
import { pool, withTransaction } from '../../db/pool';
import type { AuthUser } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { redis } from '../../redis/client';
import { orderEventsChannel, riderMetaKey, riderOrdersKey } from '../../redis/keys';
import { computeSurgeMultiplier } from '../dispatch/surge';
import { mapOrder, type OrderDto, type OrderRow } from './mapper';
import type { CreateOrderInput, OrderItem, UpdateOrderStatusInput } from './schemas';
import { canReadOrder, evaluateStatusTransition } from './stateMachine';

export type WakeWaitingOrdersHook = (riderId?: string) => Promise<void> | void;

let wakeWaitingOrdersHook: WakeWaitingOrdersHook = async () => {
  // Wired in Phase 4 when the dispatch queue/worker is registered.
};

export function setWakeWaitingOrdersHook(hook: WakeWaitingOrdersHook): void {
  wakeWaitingOrdersHook = hook;
}

export async function wakeWaitingOrders(riderId?: string): Promise<void> {
  await wakeWaitingOrdersHook(riderId);
}

function clampCoord(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function computeCanonicalRequestHash(payload: {
  restaurant_id: string;
  items: OrderItem[];
  total: number;
  dropoff_lat: number;
  dropoff_lng: number;
  prep_time_sec: number;
}): string {
  const canonical = JSON.stringify({
    dropoff_lat: payload.dropoff_lat,
    dropoff_lng: payload.dropoff_lng,
    items: payload.items.map((item) => ({
      name: item.name,
      qty: item.qty,
      unit_price: item.unit_price,
    })),
    prep_time_sec: payload.prep_time_sec,
    restaurant_id: payload.restaurant_id,
    total: payload.total,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export async function publishOrderEvent(
  orderId: string,
  payload: Record<string, unknown>
): Promise<void> {
  try {
    await redis.publish(orderEventsChannel(orderId), JSON.stringify(payload));
  } catch (err) {
    logger.warn({ err, orderId, eventType: payload.type }, 'Failed to publish order event');
  }
}

export async function createOrder(
  user: AuthUser,
  idempotencyKey: string,
  input: CreateOrderInput
): Promise<{ order: OrderDto; replayed: boolean }> {
  const items: OrderItem[] = input.items ?? [];
  const total =
    input.total !== undefined
      ? input.total
      : items.reduce((sum, item) => sum + item.qty * item.unit_price, 0);

  if (!Number.isSafeInteger(total) || total < 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Order total must be a non-negative safe integer');
  }

  const txResult = await withTransaction(async (client) => {
    const restResult = await client.query<{
      id: string;
      lat: number;
      lng: number;
      default_prep_sec: number;
    }>(
      `SELECT id, lat, lng, default_prep_sec
       FROM restaurants
       WHERE id = $1`,
      [input.restaurant_id]
    );
    const restaurant = restResult.rows[0];
    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    const pickupLat = Number(restaurant.lat);
    const pickupLng = Number(restaurant.lng);
    const dropoffLat =
      input.dropoff_lat !== undefined ? input.dropoff_lat : clampCoord(pickupLat + 0.01, -90, 90);
    const dropoffLng =
      input.dropoff_lng !== undefined ? input.dropoff_lng : clampCoord(pickupLng + 0.01, -180, 180);
    const prepTimeSec =
      input.prep_time_sec !== undefined ? input.prep_time_sec : Number(restaurant.default_prep_sec);

    const requestHash = computeCanonicalRequestHash({
      restaurant_id: restaurant.id,
      items,
      total,
      dropoff_lat: dropoffLat,
      dropoff_lng: dropoffLng,
      prep_time_sec: prepTimeSec,
    });

    const surge = await computeSurgeMultiplier(pickupLat, pickupLng, client);

    const insertResult = await client.query<OrderRow>(
      `INSERT INTO orders (
         customer_id,
         restaurant_id,
         status,
         payment_status,
         total,
         items,
         pickup_lat,
         pickup_lng,
         dropoff_lat,
         dropoff_lng,
         prep_time_sec,
         surge_multiplier,
         idempotency_key,
         request_hash
       )
       VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        user.sub,
        restaurant.id,
        total,
        JSON.stringify(items),
        pickupLat,
        pickupLng,
        dropoffLat,
        dropoffLng,
        prepTimeSec,
        surge.multiplier.toFixed(2),
        idempotencyKey,
        requestHash,
      ]
    );

    if (insertResult.rows.length === 0) {
      const existingResult = await client.query<OrderRow>(
        `SELECT *
         FROM orders
         WHERE customer_id = $1 AND idempotency_key = $2`,
        [user.sub, idempotencyKey]
      );
      const existing = existingResult.rows[0];
      if (!existing) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to load existing idempotent order');
      }
      if (existing.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      return { order: mapOrder(existing), replayed: true };
    }

    const created = insertResult.rows[0];

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, from_status, to_status, metadata)
       VALUES ($1, 'ORDER_PLACED', $2, $3, NULL, 'PLACED', $4::jsonb)`,
      [
        created.id,
        user.sub,
        user.role,
        JSON.stringify({
          total,
          surge_multiplier: surge.multiplier,
          demand: surge.demand,
          supply: surge.supply,
        }),
      ]
    );

    return { order: mapOrder(created), replayed: false };
  });

  if (!txResult.replayed) {
    await publishOrderEvent(txResult.order.id, {
      type: 'ORDER_PLACED',
      order_id: txResult.order.id,
      status: txResult.order.status,
      surge_multiplier: txResult.order.surge_multiplier,
      timestamp: new Date().toISOString(),
    });
  }

  return txResult;
}

export async function getOrderById(user: AuthUser, orderId: string): Promise<OrderDto> {
  const result = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const order = result.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  if (!canReadOrder(user, order)) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to view this order');
  }
  return mapOrder(order);
}

export async function updateOrderStatus(
  user: AuthUser,
  orderId: string,
  input: UpdateOrderStatusInput
): Promise<OrderDto> {
  const txResult = await withTransaction(async (client) => {
    // Global lock order: orders -> riders -> dispatch_offers.
    const orderResult = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const plan = evaluateStatusTransition(user, order, input.status);
    if (plan.noop) {
      return {
        order: mapOrder(order),
        changed: false,
        fromStatus: order.status,
        releasedRider: null as { id: string; activeOrders: number } | null,
      };
    }

    let releasedRider: { id: string; activeOrders: number } | null = null;
    if (plan.releaseRider && order.assigned_rider_id) {
      const riderLock = await client.query<{ id: string }>(
        'SELECT id FROM riders WHERE id = $1 FOR UPDATE',
        [order.assigned_rider_id]
      );
      if (riderLock.rows[0]) {
        const riderUpdate = await client.query<{ active_orders: number }>(
          `UPDATE riders
           SET active_orders = GREATEST(0, active_orders - 1)
           WHERE id = $1
           RETURNING active_orders`,
          [order.assigned_rider_id]
        );
        releasedRider = {
          id: order.assigned_rider_id,
          activeOrders: Number(riderUpdate.rows[0]?.active_orders ?? 0),
        };
      }
    }

    if (plan.cancelPendingOffers) {
      await client.query(
        `SELECT id
         FROM dispatch_offers
         WHERE order_id = $1 AND status = 'PENDING'
         ORDER BY id ASC
         FOR UPDATE`,
        [order.id]
      );
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [order.id]
      );
    }

    let updateQuery: string;
    let updateParams: unknown[];

    switch (input.status) {
      case 'ACCEPTED':
        updateQuery = `UPDATE orders
                       SET status = 'ACCEPTED', accepted_at = COALESCE(accepted_at, NOW()), updated_at = NOW()
                       WHERE id = $1
                       RETURNING *`;
        updateParams = [order.id];
        break;
      case 'READY':
        updateQuery = `UPDATE orders
                       SET status = 'READY', ready_at = COALESCE(ready_at, NOW()), updated_at = NOW()
                       WHERE id = $1
                       RETURNING *`;
        updateParams = [order.id];
        break;
      case 'PICKED_UP':
        updateQuery = `UPDATE orders
                       SET status = 'PICKED_UP', picked_up_at = COALESCE(picked_up_at, NOW()), updated_at = NOW()
                       WHERE id = $1
                       RETURNING *`;
        updateParams = [order.id];
        break;
      case 'DELIVERED':
        updateQuery = `UPDATE orders
                       SET status = 'DELIVERED', delivered_at = COALESCE(delivered_at, NOW()), updated_at = NOW()
                       WHERE id = $1
                       RETURNING *`;
        updateParams = [order.id];
        break;
      case 'CANCELLED':
        updateQuery = `UPDATE orders
                       SET status = 'CANCELLED',
                           cancelled_at = COALESCE(cancelled_at, NOW()),
                           cancel_reason = $2,
                           updated_at = NOW()
                       WHERE id = $1
                       RETURNING *`;
        updateParams = [order.id, input.reason ?? null];
        break;
    }

    const updatedResult = await client.query<OrderRow>(updateQuery, updateParams);
    const updatedOrder = updatedResult.rows[0];

    if (plan.writeOutboxReady) {
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_id, payload)
         VALUES ('ORDER_READY', $1, $2::jsonb)`,
        [
          updatedOrder.id,
          JSON.stringify({
            order_id: updatedOrder.id,
            restaurant_id: updatedOrder.restaurant_id,
            pickup_lat: updatedOrder.pickup_lat,
            pickup_lng: updatedOrder.pickup_lng,
          }),
        ]
      );
    }

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, from_status, to_status, metadata)
       VALUES ($1, 'STATUS_CHANGED', $2, $3, $4, $5, $6::jsonb)`,
      [
        updatedOrder.id,
        user.sub,
        user.role,
        order.status,
        input.status,
        JSON.stringify(input.reason ? { reason: input.reason } : {}),
      ]
    );

    return {
      order: mapOrder(updatedOrder),
      changed: true,
      fromStatus: order.status,
      releasedRider,
    };
  });

  if (txResult.changed) {
    if (txResult.releasedRider) {
      const { id: riderId, activeOrders } = txResult.releasedRider;
      await redis.srem(riderOrdersKey(riderId), orderId);
      await redis.hset(riderMetaKey(riderId), 'active_orders', String(activeOrders));
      await wakeWaitingOrders(riderId);
    }

    await publishOrderEvent(orderId, {
      type: 'STATUS_CHANGED',
      order_id: orderId,
      from_status: txResult.fromStatus,
      to_status: txResult.order.status,
      status: txResult.order.status,
      timestamp: new Date().toISOString(),
    });
  }

  return txResult.order;
}
