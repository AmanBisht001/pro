import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { pool } from '../src/db/pool';
import { evaluateBatchDetour } from '../src/modules/dispatch/batching';
import { startOutboxPoller, stopOutboxPoller, reconcileWaitingOrders } from '../src/modules/dispatch/outboxPoller';
import {
  closeDispatchQueues,
  dispatchOrderQueue,
  offerTimeoutQueue,
  startDispatchWorkers,
  stopDispatchWorkers,
} from '../src/modules/dispatch/queue';
import {
  dispatchOrder,
  expireOffer,
  MAX_DISPATCH_RETRIES,
  triggerWaitingOrdersDispatch,
} from '../src/modules/dispatch/service';
import { setWakeWaitingOrdersHook } from '../src/modules/orders/service';
import { redis } from '../src/redis/client';
import { riderMetaKey, riderOrdersKey } from '../src/redis/keys';
import {
  apiRequest,
  resetData,
  setupInfra,
  startTestServer,
  teardownInfra,
  type TestServer,
} from './helpers';

interface EvalPayload {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

interface OffersPayload {
  offers: Array<{ offer_id: string; order_id: string }>;
}

interface OrderPayload {
  id: string;
  status: string;
  assigned_rider_id: string | null;
}

async function waitFor<T>(
  check: () => Promise<T | null | false>,
  timeoutMs = 8000,
  intervalMs = 150
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Phase 4: outbox-bullmq async dispatch, batching, and atomic offers', () => {
  let srv: TestServer;

  beforeAll(async () => {
    await setupInfra();
    srv = await startTestServer();
    setWakeWaitingOrdersHook(async () => {
      await triggerWaitingOrdersDispatch();
    });
    startOutboxPoller(150, 10000);
    startDispatchWorkers({
      onDispatchOrder: async ({ orderId, attempt }) => {
        await dispatchOrder(orderId, attempt);
      },
      onOfferTimeout: async ({ offerId }) => {
        await expireOffer(offerId);
      },
    });
  });

  beforeEach(async () => {
    await dispatchOrderQueue.drain(true);
    await offerTimeoutQueue.drain(true);
    await resetData();
  });

  afterAll(async () => {
    stopOutboxPoller();
    await stopDispatchWorkers();
    await closeDispatchQueues();
    if (srv) {
      await srv.close();
    }
    await teardownInfra();
  });

  async function seedActors(riders: number, riderCapacity = 2) {
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const res = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: {
        riders,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: riderCapacity,
      },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;
    expect(res.status).toBe(201);
    return res.body;
  }

  async function createReadyOrder(
    customerToken: string,
    restaurantId: string,
    restaurantToken: string,
    key: string,
    dropoff?: { lat: number; lng: number }
  ): Promise<string> {
    const createRes = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: customerToken,
      headers: { 'Idempotency-Key': key },
      body: { restaurant_id: restaurantId, total: 500, dropoff },
    });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id;

    await pool.query(
      "UPDATE orders SET payment_status = 'PAID', paid_at = NOW(), status = 'ACCEPTED', accepted_at = NOW() WHERE id = $1",
      [orderId]
    );

    const readyRes = await apiRequest<OrderPayload>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: restaurantToken,
        body: { status: 'READY' },
      }
    );
    expect(readyRes.status).toBe(200);
    return orderId;
  }

  it('dispatches asynchronously via outbox to nearest rider, returns exact offers shape, and accepts atomically', async () => {
    const actors = await seedActors(2);
    const [riderNear, riderFar] = actors.riders;
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    await apiRequest(srv.baseUrl, `/api/riders/${riderNear.id}/location`, {
      method: 'POST',
      token: riderNear.token,
      body: { lat: 12.9718, lng: 77.5946 },
    });
    await apiRequest(srv.baseUrl, `/api/riders/${riderFar.id}/location`, {
      method: 'POST',
      token: riderFar.token,
      body: { lat: 12.9916, lng: 77.5946 },
    });

    const orderId = await createReadyOrder(
      customer.token,
      restaurant.id,
      restaurant.token,
      'dispatch-1'
    );

    const offer = await waitFor(async () => {
      const res = await apiRequest<OffersPayload>(
        srv.baseUrl,
        `/api/riders/${riderNear.id}/offers`,
        { token: riderNear.token }
      );
      if (res.status !== 200 || res.body.offers.length === 0) return null;
      return res.body.offers[0];
    });

    expect(Object.keys(offer).sort()).toEqual(['offer_id', 'order_id']);
    expect(offer.order_id).toBe(orderId);

    const acceptRes = await apiRequest<OrderPayload>(
      srv.baseUrl,
      `/api/riders/${riderNear.id}/offers/${offer.offer_id}/accept`,
      { method: 'POST', token: riderNear.token }
    );
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.assigned_rider_id).toBe(riderNear.id);

    const dbRider = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [riderNear.id]
    );
    expect(dbRider.rows[0].active_orders).toBe(1);
    expect(await redis.sismember(riderOrdersKey(riderNear.id), orderId)).toBe(1);
    expect(await redis.hget(riderMetaKey(riderNear.id), 'active_orders')).toBe('1');
  });

  it('moves offer to next rider on reject and on offer expiry, and rejects late accept with 409 OFFER_EXPIRED', async () => {
    const actors = await seedActors(3);
    const [r1, r2, r3] = actors.riders;
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    await apiRequest(srv.baseUrl, `/api/riders/${r1.id}/location`, {
      method: 'POST',
      token: r1.token,
      body: { lat: 12.9717, lng: 77.5946 },
    });
    await apiRequest(srv.baseUrl, `/api/riders/${r2.id}/location`, {
      method: 'POST',
      token: r2.token,
      body: { lat: 12.975, lng: 77.5946 },
    });
    await apiRequest(srv.baseUrl, `/api/riders/${r3.id}/location`, {
      method: 'POST',
      token: r3.token,
      body: { lat: 12.98, lng: 77.5946 },
    });

    const orderId = await createReadyOrder(
      customer.token,
      restaurant.id,
      restaurant.token,
      'dispatch-reject-expire'
    );

    // Wait for initial offer to r1.
    const offer1 = await waitFor(async () => {
      const res = await apiRequest<OffersPayload>(srv.baseUrl, `/api/riders/${r1.id}/offers`, {
        token: r1.token,
      });
      return res.body.offers[0] ?? null;
    });

    // Reject moves offer to r2.
    const rejectRes = await apiRequest(
      srv.baseUrl,
      `/api/riders/${r1.id}/offers/${offer1.offer_id}/reject`,
      { method: 'POST', token: r1.token }
    );
    expect(rejectRes.status).toBe(200);

    const offer2 = await waitFor(async () => {
      const res = await apiRequest<OffersPayload>(srv.baseUrl, `/api/riders/${r2.id}/offers`, {
        token: r2.token,
      });
      return res.body.offers[0] ?? null;
    });
    expect(offer2.order_id).toBe(orderId);

    // Force expires_at into the past BEFORE timeout worker runs -> accept returns 409 OFFER_EXPIRED.
    await pool.query(
      "UPDATE dispatch_offers SET expires_at = NOW() - interval '2 seconds' WHERE id = $1",
      [offer2.offer_id]
    );
    const lateAccept = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`,
      { method: 'POST', token: r2.token }
    );
    expect(lateAccept.status).toBe(409);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

    // Run expireOffer -> increments offer_timeout_count and moves offer to r3.
    const expResult = await expireOffer(offer2.offer_id);
    expect(expResult.expired).toBe(true);

    const offer3 = await waitFor(async () => {
      const res = await apiRequest<OffersPayload>(srv.baseUrl, `/api/riders/${r3.id}/offers`, {
        token: r3.token,
      });
      return res.body.offers[0] ?? null;
    });
    expect(offer3.order_id).toBe(orderId);

    const orderRow = await pool.query<{ offer_timeout_count: number }>(
      'SELECT offer_timeout_count FROM orders WHERE id = $1',
      [orderId]
    );
    expect(orderRow.rows[0].offer_timeout_count).toBe(1);
  });

  it('evaluates batching detour correctly (accepts <= 1500m, rejects > 1500m)', () => {
    const base = { lat: 12.9716, lng: 77.5946 };

    const closeBatch = evaluateBatchDetour({
      riderLocation: base,
      existingOrder: {
        status: 'READY',
        pickup: { lat: 12.972, lng: 77.5946 },
        dropoff: { lat: 12.982, lng: 77.5946 },
      },
      newOrder: {
        pickup: { lat: 12.9725, lng: 77.5946 },
        dropoff: { lat: 12.983, lng: 77.5946 },
      },
      maxDetourMeters: 1500,
    });
    expect(closeBatch.eligible).toBe(true);
    expect(closeBatch.detourMeters).toBeLessThanOrEqual(1500);

    const farBatch = evaluateBatchDetour({
      riderLocation: base,
      existingOrder: {
        status: 'PICKED_UP',
        pickup: base,
        dropoff: { lat: 12.9716, lng: 77.6246 }, // ~3.2km East
      },
      newOrder: {
        pickup: { lat: 12.9716, lng: 77.5646 }, // ~3.2km West
        dropoff: { lat: 12.9716, lng: 77.5446 }, // ~5.4km West
      },
      maxDetourMeters: 1500,
    });
    expect(farBatch.eligible).toBe(false);
    expect(farBatch.detourMeters).toBeGreaterThan(1500);
  });

  it('prefers batch-eligible rider (detour <= 1500m) over closer rider with detour > 1500m', async () => {
    const actors = await seedActors(2, 2);
    const [farDetourRider, closeBatchRider] = actors.riders;
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const baseLat = 12.9716;
    const baseLng = 77.5946;

    // Both riders are busy (active_orders=1, capacity=2).
    await apiRequest(srv.baseUrl, `/api/riders/${farDetourRider.id}/location`, {
      method: 'POST',
      token: farDetourRider.token,
      body: { lat: baseLat + 0.0002, lng: baseLng },
    });
    await apiRequest(srv.baseUrl, `/api/riders/${closeBatchRider.id}/location`, {
      method: 'POST',
      token: closeBatchRider.token,
      body: { lat: baseLat + 0.002, lng: baseLng },
    });

    // Existing order for farDetourRider goes South (~2.8km), opposite the new North order
    // (detour ~2446m > 1500m threshold).
    const orderFar = await createReadyOrder(
      customer.token,
      restaurant.id,
      restaurant.token,
      'batch-existing-far',
      { lat: baseLat - 0.025, lng: baseLng }
    );
    await pool.query('DELETE FROM outbox_events WHERE aggregate_id = $1', [orderFar]);
    await pool.query(
      "UPDATE orders SET status = 'PICKED_UP', picked_up_at = NOW(), assigned_rider_id = $1 WHERE id = $2",
      [farDetourRider.id, orderFar]
    );
    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = $1', [farDetourRider.id]);
    await redis.hset(riderMetaKey(farDetourRider.id), 'active_orders', '1');

    // Existing order for closeBatchRider goes North (~1km) along the new order's path
    // (detour ~445m <= 1500m threshold).
    const orderClose = await createReadyOrder(
      customer.token,
      restaurant.id,
      restaurant.token,
      'batch-existing-close',
      { lat: baseLat + 0.01, lng: baseLng }
    );
    await pool.query('DELETE FROM outbox_events WHERE aggregate_id = $1', [orderClose]);
    await pool.query(
      "UPDATE orders SET status = 'PICKED_UP', picked_up_at = NOW(), assigned_rider_id = $1 WHERE id = $2",
      [closeBatchRider.id, orderClose]
    );
    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = $1', [closeBatchRider.id]);
    await redis.hset(riderMetaKey(closeBatchRider.id), 'active_orders', '1');

    // New order goes North (~1.1km), matching closeBatchRider's route.
    // Delete outbox row so the direct dispatchOrder call below is not raced by the poller.
    const newOrderId = await createReadyOrder(
      customer.token,
      restaurant.id,
      restaurant.token,
      'batch-new-north',
      { lat: baseLat + 0.011, lng: baseLng }
    );
    await pool.query('DELETE FROM outbox_events WHERE aggregate_id = $1', [newOrderId]);
    await pool.query("DELETE FROM dispatch_offers WHERE order_id = $1", [newOrderId]);

    const dispatched = await dispatchOrder(newOrderId, 0);
    expect(dispatched.matched).toBe(true);
    expect(dispatched.riderId).toBe(closeBatchRider.id);
    expect(dispatched.isBatched).toBe(true);

    const offerRow = await pool.query<{ is_batched: boolean; detour_meters: number | null }>(
      'SELECT is_batched, detour_meters FROM dispatch_offers WHERE id = $1',
      [dispatched.offerId]
    );
    expect(offerRow.rows[0].is_batched).toBe(true);
    expect(offerRow.rows[0].detour_meters).not.toBeNull();
    expect(Number(offerRow.rows[0].detour_meters)).toBeLessThanOrEqual(1500);
  });

  it('stops re-enqueueing retries at MAX_DISPATCH_RETRIES or stale ready_at and age-gates reconcileWaitingOrders', async () => {
    const actors = await seedActors(0);
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    // Create orders directly as READY (no outbox row) so background outboxPoller cannot race this test.
    const makeDirectReadyOrder = async (key: string): Promise<string> => {
      const res = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': key },
        body: { restaurant_id: restaurant.id, total: 500 },
      });
      expect(res.status).toBe(201);
      await pool.query(
        "UPDATE orders SET payment_status = 'PAID', paid_at = NOW(), status = 'READY', ready_at = NOW() WHERE id = $1",
        [res.body.id]
      );
      return res.body.id;
    };

    // 1. Order with no nearby riders and attempt >= MAX_DISPATCH_RETRIES does not enqueue retry.
    const orderCapId = await makeDirectReadyOrder('retry-cap-order');
    await dispatchOrderQueue.drain(true);

    const capResult = await dispatchOrder(orderCapId, MAX_DISPATCH_RETRIES);
    expect(capResult.matched).toBe(false);
    expect(await dispatchOrderQueue.getDelayedCount()).toBe(0);
    expect(await dispatchOrderQueue.getWaitingCount()).toBe(0);

    // 2. Order READY > 15 minutes ago does not enqueue retry even with attempt=0.
    const orderStaleId = await makeDirectReadyOrder('retry-stale-order');
    await pool.query(
      "UPDATE orders SET ready_at = NOW() - interval '16 minutes' WHERE id = $1",
      [orderStaleId]
    );
    await dispatchOrderQueue.drain(true);

    const staleResult = await dispatchOrder(orderStaleId, 0);
    expect(staleResult.matched).toBe(false);
    expect(await dispatchOrderQueue.getDelayedCount()).toBe(0);
    expect(await dispatchOrderQueue.getWaitingCount()).toBe(0);

    // 3. reconcileWaitingOrders skips stale (>15 min) orders and picks up only recent (>10s, <15 min).
    await pool.query(
      "UPDATE orders SET ready_at = NOW() - interval '30 seconds' WHERE id = $1",
      [orderCapId]
    );
    const reconciled = await reconcileWaitingOrders(20);
    expect(reconciled).toBe(1);
  });
});
