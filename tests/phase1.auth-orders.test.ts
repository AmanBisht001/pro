import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env';
import { pool } from '../src/db/pool';
import { setWakeWaitingOrdersHook } from '../src/modules/orders/service';
import { redis } from '../src/redis/client';
import { REDIS_KEYS, riderMetaKey, riderOrdersKey } from '../src/redis/keys';
import {
  apiRequest,
  resetData,
  setupInfra,
  startTestServer,
  teardownInfra,
  type TestServer,
} from './helpers';

interface AuthPayload {
  token: string;
  user: {
    id: string;
    email: string;
    name: string;
    role: string;
    rider_id: string | null;
    restaurant_id: string | null;
  };
}

interface EvalPayload {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

interface OrderPayload {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: string;
  payment_status: string;
  total: number;
  dropoff_lat: number;
  dropoff_lng: number;
  surge_multiplier: number;
}

describe('Phase 1: auth, eval actors hook, and orders state machine', () => {
  let srv: TestServer;

  beforeAll(async () => {
    await setupInfra();
    srv = await startTestServer();
  });

  beforeEach(async () => {
    await resetData();
    setWakeWaitingOrdersHook(async () => {});
  });

  afterAll(async () => {
    if (srv) {
      await srv.close();
    }
    await teardownInfra();
  });

  it('registers and logs in customer, restaurant, and rider with distinct IDs', async () => {
    const cust = await apiRequest<AuthPayload>(srv.baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { email: 'cust@example.com', password: 'password123', name: 'Cust', role: 'customer' },
    });
    expect(cust.status).toBe(201);
    expect(cust.body.user.role).toBe('customer');
    expect(cust.body.user.rider_id).toBeNull();
    expect(cust.body.user.restaurant_id).toBeNull();

    const rest = await apiRequest<AuthPayload>(srv.baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        email: 'rest@example.com',
        password: 'password123',
        name: 'Rest Owner',
        role: 'restaurant',
        restaurant_name: 'Tomato Kitchen',
        lat: 12.9716,
        lng: 77.5946,
      },
    });
    expect(rest.status).toBe(201);
    expect(rest.body.user.restaurant_id).toBeTruthy();
    expect(rest.body.user.restaurant_id).not.toBe(rest.body.user.id);
    expect(rest.body.user.rider_id).toBeNull();

    const rider = await apiRequest<AuthPayload>(srv.baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        email: 'rider@example.com',
        password: 'password123',
        name: 'Rider One',
        role: 'rider',
        capacity: 3,
      },
    });
    expect(rider.status).toBe(201);
    expect(rider.body.user.rider_id).toBeTruthy();
    expect(rider.body.user.rider_id).not.toBe(rider.body.user.id);
    expect(rider.body.user.restaurant_id).toBeNull();

    const dup = await apiRequest<{ error: { code: string } }>(srv.baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { email: 'cust@example.com', password: 'password123', name: 'Dup', role: 'customer' },
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_EXISTS');

    const loginOk = await apiRequest<AuthPayload>(srv.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'rider@example.com', password: 'password123' },
    });
    expect(loginOk.status).toBe(200);
    expect(loginOk.body.user.rider_id).toBe(rider.body.user.rider_id);

    const loginBad = await apiRequest<{ error: { code: string } }>(srv.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'rider@example.com', password: 'wrong' },
    });
    expect(loginBad.status).toBe(401);
    expect(loginBad.body.error.code).toBe('UNAUTHORIZED');
  });

  it('blocks admin self-registration with 400', async () => {
    const res = await apiRequest<{ error: { code: string } }>(srv.baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { email: 'admin@example.com', password: 'password123', name: 'Admin', role: 'admin' },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('seeds eval actors with exact JSON shape and Redis GEO/meta, and returns 404 when disabled', async () => {
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    try {
      (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';

      const seeded = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
        method: 'POST',
        body: {
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 3,
        },
      });
      expect(seeded.status).toBe(201);
      expect(Object.keys(seeded.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
      expect(seeded.body.riders).toHaveLength(2);
      expect(seeded.body.restaurants).toHaveLength(1);
      expect(seeded.body.customers).toHaveLength(1);

      for (const r of seeded.body.riders) {
        expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
        expect(r.capacity).toBe(3);

        const dbRow = await pool.query<{ status: string; last_seen_at: Date | null }>(
          'SELECT status, last_seen_at FROM riders WHERE id = $1',
          [r.id]
        );
        expect(dbRow.rows[0]?.status).toBe('ONLINE');
        expect(dbRow.rows[0]?.last_seen_at).not.toBeNull();

        const score = await redis.zscore(REDIS_KEYS.ridersLastSeen, r.id);
        expect(score).not.toBeNull();

        const pos = await redis.geopos(REDIS_KEYS.ridersGeo, r.id);
        expect(pos[0]).not.toBeNull();

        const meta = await redis.hgetall(riderMetaKey(r.id));
        expect(meta.status).toBe('ONLINE');
        expect(meta.capacity).toBe('3');
        expect(meta.active_orders).toBe('0');
      }

      (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'false';
      const disabled = await apiRequest<{ error: { code: string } }>(
        srv.baseUrl,
        '/api/eval/actors',
        {
          method: 'POST',
          body: { near: { lat: 12.9716, lng: 77.5946 } },
        }
      );
      expect(disabled.status).toBe(404);
      expect(disabled.body.error.code).toBe('NOT_FOUND');
    } finally {
      (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;
    }
  });

  it('handles idempotent replay, parallel Promise.all create, nested dropoff, and hash mismatch 409', async () => {
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const actors = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 } },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;

    const customer = actors.body.customers[0];
    const restaurant = actors.body.restaurants[0];

    const missingKey = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      '/api/orders',
      {
        method: 'POST',
        token: customer.token,
        body: { restaurant_id: restaurant.id, total: 500 },
      }
    );
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    const payload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Margherita', qty: 2, unit_price: 250 }],
      dropoff: { lat: 12.9816, lng: 77.6046 },
    };

    const parallelResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
          method: 'POST',
          token: customer.token,
          headers: { 'Idempotency-Key': 'parallel-key-1' },
          body: payload,
        })
      )
    );

    const createdCount = parallelResults.filter((r) => r.status === 201).length;
    const replayCount = parallelResults.filter((r) => r.status === 200).length;
    expect(createdCount).toBe(1);
    expect(replayCount).toBe(4);

    const orderIds = new Set(parallelResults.map((r) => r.body.id));
    expect(orderIds.size).toBe(1);

    const order = parallelResults[0].body;
    expect(typeof order.total).toBe('number');
    expect(order.total).toBe(500);
    expect(order.dropoff_lat).toBeCloseTo(12.9816, 4);
    expect(order.dropoff_lng).toBeCloseTo(77.6046, 4);

    const replay = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'parallel-key-1' },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(order.id);

    const eventsCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM order_events WHERE order_id = $1',
      [order.id]
    );
    expect(Number(eventsCount.rows[0].count)).toBe(1);

    const conflict = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      '/api/orders',
      {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': 'parallel-key-1' },
        body: {
          restaurant_id: restaurant.id,
          total: 999,
        },
      }
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('enforces RBAC, payment gate, legal/illegal transitions, outbox READY, cancellation, and rider release', async () => {
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const actors = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 2, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 } },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;

    const [cust1, cust2] = actors.body.customers;
    const restaurant = actors.body.restaurants[0];
    const [rider1, rider2] = actors.body.riders;

    const wakeSpy = vi.fn(async () => {});
    setWakeWaitingOrdersHook(wakeSpy);

    const createRes = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1.token,
      headers: { 'Idempotency-Key': 'order-flow-1' },
      body: { restaurant_id: restaurant.id, total: 420 },
    });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id;

    // RBAC: another customer cannot read order.
    const forbiddenRead = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}`,
      { token: cust2.token }
    );
    expect(forbiddenRead.status).toBe(403);

    // RBAC: restaurant cannot create orders.
    const forbiddenCreate = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      '/api/orders',
      {
        method: 'POST',
        token: restaurant.token,
        headers: { 'Idempotency-Key': 'rest-create' },
        body: { restaurant_id: restaurant.id, total: 100 },
      }
    );
    expect(forbiddenCreate.status).toBe(403);

    // Unpaid PLACED -> ACCEPTED returns 409 PAYMENT_REQUIRED.
    const unpaidAccept = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      }
    );
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // Illegal transition PLACED -> READY returns 409.
    const illegalReady = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'READY' },
      }
    );
    expect(illegalReady.status).toBe(409);
    expect(illegalReady.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');

    // Simulate payment settled in DB (webhook implemented in Phase 2).
    await pool.query(
      "UPDATE orders SET payment_status = 'PAID', paid_at = NOW() WHERE id = $1",
      [orderId]
    );

    const accept1 = await apiRequest<OrderPayload>(srv.baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    expect(accept1.status).toBe(200);
    expect(accept1.body.status).toBe('ACCEPTED');

    // Idempotent ACCEPTED -> ACCEPTED with zero duplicate event.
    const accept2 = await apiRequest<OrderPayload>(srv.baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    expect(accept2.status).toBe(200);

    const eventsAfterAccept = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM order_events WHERE order_id = $1',
      [orderId]
    );
    expect(Number(eventsAfterAccept.rows[0].count)).toBe(2);

    // Customer cannot mark ACCEPTED -> READY.
    const custReady = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: cust1.token,
        body: { status: 'READY' },
      }
    );
    expect(custReady.status).toBe(403);

    // Restaurant marks ACCEPTED -> READY; outbox_events row created in same tx.
    const readyRes = await apiRequest<OrderPayload>(srv.baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.status).toBe('READY');

    const outbox = await pool.query<{ event_type: string; aggregate_id: string }>(
      'SELECT event_type, aggregate_id FROM outbox_events WHERE aggregate_id = $1',
      [orderId]
    );
    expect(outbox.rows).toEqual([{ event_type: 'ORDER_READY', aggregate_id: orderId }]);

    // Customer cannot cancel READY order.
    const custCancelReady = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: cust1.token,
        body: { status: 'CANCELLED' },
      }
    );
    expect(custCancelReady.status).toBe(403);

    // Simulate rider1 assignment + pending offer for cancellation release test.
    await pool.query('UPDATE orders SET assigned_rider_id = $1 WHERE id = $2', [
      rider1.id,
      orderId,
    ]);
    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = $1', [rider1.id]);
    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')`,
      [orderId, rider2.id]
    );
    await redis.sadd(riderOrdersKey(rider1.id), orderId);
    await redis.hset(riderMetaKey(rider1.id), 'active_orders', '1');

    // Unrelated rider2 cannot pick up order assigned to rider1.
    const wrongRiderPickup = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: rider2.token,
        body: { status: 'PICKED_UP' },
      }
    );
    expect(wrongRiderPickup.status).toBe(403);

    // Restaurant cancels READY order -> cancels offer, decrements active_orders, clears Redis set, calls wake hook.
    const cancelReady = await apiRequest<OrderPayload>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'CANCELLED', reason: 'Out of stock' },
      }
    );
    expect(cancelReady.status).toBe(200);
    expect(cancelReady.body.status).toBe('CANCELLED');

    const riderAfterCancel = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider1.id]
    );
    expect(riderAfterCancel.rows[0].active_orders).toBe(0);
    expect(await redis.sismember(riderOrdersKey(rider1.id), orderId)).toBe(0);
    expect(await redis.hget(riderMetaKey(rider1.id), 'active_orders')).toBe('0');
    expect(wakeSpy).toHaveBeenCalledWith(rider1.id);

    const offersAfterCancel = await pool.query<{ status: string }>(
      'SELECT status FROM dispatch_offers WHERE order_id = $1',
      [orderId]
    );
    expect(offersAfterCancel.rows[0].status).toBe('CANCELLED');

    // Illegal transition from CANCELLED -> ACCEPTED.
    const illegalAfterCancel = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      }
    );
    expect(illegalAfterCancel.status).toBe(409);
    expect(illegalAfterCancel.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');

    // Customer cancellation matrix on PLACED order.
    const create2 = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1.token,
      headers: { 'Idempotency-Key': 'order-flow-2' },
      body: { restaurant_id: restaurant.id, total: 300 },
    });
    expect(create2.status).toBe(201);
    const custCancelPlaced = await apiRequest<OrderPayload>(
      srv.baseUrl,
      `/api/orders/${create2.body.id}/status`,
      {
        method: 'POST',
        token: cust1.token,
        body: { status: 'CANCELLED', reason: 'Changed mind' },
      }
    );
    expect(custCancelPlaced.status).toBe(200);
    expect(custCancelPlaced.body.status).toBe('CANCELLED');

    // DELIVERED flow: READY -> PICKED_UP -> DELIVERED releases rider and invokes wake hook.
    const create3 = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1.token,
      headers: { 'Idempotency-Key': 'order-flow-3' },
      body: { restaurant_id: restaurant.id, total: 650 },
    });
    expect(create3.status).toBe(201);
    const order3Id = create3.body.id;

    await pool.query(
      "UPDATE orders SET payment_status = 'PAID', paid_at = NOW(), status = 'READY', ready_at = NOW(), assigned_rider_id = $1 WHERE id = $2",
      [rider1.id, order3Id]
    );
    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = $1', [rider1.id]);
    await redis.sadd(riderOrdersKey(rider1.id), order3Id);
    await redis.hset(riderMetaKey(rider1.id), 'active_orders', '1');
    wakeSpy.mockClear();

    const pickupRes = await apiRequest<OrderPayload>(
      srv.baseUrl,
      `/api/orders/${order3Id}/status`,
      { method: 'POST', token: rider1.token, body: { status: 'PICKED_UP' } }
    );
    expect(pickupRes.status).toBe(200);
    expect(pickupRes.body.status).toBe('PICKED_UP');

    const deliveredRes = await apiRequest<OrderPayload>(
      srv.baseUrl,
      `/api/orders/${order3Id}/status`,
      { method: 'POST', token: rider1.token, body: { status: 'DELIVERED' } }
    );
    expect(deliveredRes.status).toBe(200);
    expect(deliveredRes.body.status).toBe('DELIVERED');

    const riderAfterDeliver = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider1.id]
    );
    expect(riderAfterDeliver.rows[0].active_orders).toBe(0);
    expect(await redis.sismember(riderOrdersKey(rider1.id), order3Id)).toBe(0);
    expect(await redis.hget(riderMetaKey(rider1.id), 'active_orders')).toBe('0');
    expect(wakeSpy).toHaveBeenCalledWith(rider1.id);

    // Illegal transition DELIVERED -> ACCEPTED.
    const illegalAfterDeliver = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${order3Id}/status`,
      { method: 'POST', token: restaurant.token, body: { status: 'ACCEPTED' } }
    );
    expect(illegalAfterDeliver.status).toBe(409);
    expect(illegalAfterDeliver.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');
  });
});
