import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { pool } from '../src/db/pool';
import {
  closeDispatchQueues,
  dispatchOrderQueue,
  offerTimeoutQueue,
} from '../src/modules/dispatch/queue';
import { expireOffer } from '../src/modules/dispatch/service';
import { computeSurgeMultiplier } from '../src/modules/dispatch/surge';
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

describe('Phase 7: concurrency races, rate limiting, and surge', () => {
  let srv: TestServer;

  beforeAll(async () => {
    await setupInfra();
    srv = await startTestServer();
  });

  beforeEach(async () => {
    await dispatchOrderQueue.drain(true);
    await offerTimeoutQueue.drain(true);
    await resetData();
  });

  afterAll(async () => {
    await closeDispatchQueues();
    if (srv) {
      await srv.close();
    }
    await teardownInfra();
  });

  async function seedActors(params: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    rider_capacity?: number;
  }) {
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const res = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: {
        riders: params.riders ?? 1,
        restaurants: params.restaurants ?? 1,
        customers: params.customers ?? 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: params.rider_capacity ?? 2,
      },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;
    expect(res.status).toBe(201);
    return res.body;
  }

  async function insertReadyOrder(customerToken: string, restaurantId: string, key: string) {
    const created = await apiRequest<{ id: string }>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: customerToken,
      headers: { 'Idempotency-Key': key },
      body: { restaurant_id: restaurantId, total: 500 },
    });
    expect(created.status).toBe(201);
    const orderId = created.body.id;

    await pool.query(
      "UPDATE orders SET payment_status = 'PAID', paid_at = NOW(), status = 'READY', ready_at = NOW() WHERE id = $1",
      [orderId]
    );
    return orderId;
  }

  it('20 parallel accepts on the SAME offer -> exactly 1 200, 19 409, 1 DB assignment', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const rider = actors.riders[0];
    const orderId = await insertReadyOrder(
      actors.customers[0].token,
      actors.restaurants[0].id,
      'race-same-offer'
    );

    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')
       RETURNING id`,
      [orderId, rider.id]
    );
    const offerId = offerInsert.rows[0].id;

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        apiRequest(srv.baseUrl, `/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          token: rider.token,
        })
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(19);

    const orderRow = await pool.query<{ assigned_rider_id: string | null }>(
      'SELECT assigned_rider_id FROM orders WHERE id = $1',
      [orderId]
    );
    expect(orderRow.rows[0].assigned_rider_id).toBe(rider.id);

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id]
    );
    expect(riderRow.rows[0].active_orders).toBe(1);

    // Timeout worker firing immediately after valid accept is a safe no-op.
    const exp = await expireOffer(offerId);
    expect(exp.expired).toBe(false);
    const offerStatus = await pool.query<{ status: string }>(
      'SELECT status FROM dispatch_offers WHERE id = $1',
      [offerId]
    );
    expect(offerStatus.rows[0].status).toBe('ACCEPTED');
  });

  it('20 parallel accepts across different offers for capacity=1 rider -> 1 200, 19 409, active_orders=1', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
    const rider = actors.riders[0];
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    const offerIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const orderId = await insertReadyOrder(customer.token, restaurant.id, `race-cap1-${i}`);
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')
         RETURNING id`,
        [orderId, rider.id]
      );
      offerIds.push(ins.rows[0].id);
    }

    const results = await Promise.all(
      offerIds.map((offerId) =>
        apiRequest(srv.baseUrl, `/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          token: rider.token,
        })
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(19);

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id]
    );
    expect(riderRow.rows[0].active_orders).toBe(1);
  });

  it('parallel accepts targeting a capacity=2 rider never exceed capacity', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const rider = actors.riders[0];
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    const offerIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const orderId = await insertReadyOrder(customer.token, restaurant.id, `race-cap2-${i}`);
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')
         RETURNING id`,
        [orderId, rider.id]
      );
      offerIds.push(ins.rows[0].id);
    }

    const results = await Promise.all(
      offerIds.map((offerId) =>
        apiRequest(srv.baseUrl, `/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          token: rider.token,
        })
      )
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409)).toHaveLength(8);

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id]
    );
    expect(riderRow.rows[0].active_orders).toBe(2);
  });

  it('enforces per-actor rate limiting (429 + Retry-After) without blocking other users or /api/eval/actors', async () => {
    const actors = await seedActors({ riders: 0, restaurants: 1, customers: 2 });
    const [cust1, cust2] = actors.customers;
    const restaurantId = actors.restaurants[0].id;

    const orderRes = await apiRequest<{ id: string }>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1.token,
      headers: { 'Idempotency-Key': 'rl-order-1' },
      body: { restaurant_id: restaurantId, total: 200 },
    });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id;

    // support bucket limit is 30 per 60s per user.
    const responses = [];
    for (let i = 0; i < 31; i++) {
      responses.push(
        await apiRequest(srv.baseUrl, '/api/support/ask', {
          method: 'POST',
          token: cust1.token,
          body: { order_id: orderId, question: 'where is my order?' },
        })
      );
    }
    const last = responses[30];
    expect(last.status).toBe(429);
    expect((last.body as { error: { code: string } }).error.code).toBe('RATE_LIMIT_EXCEEDED');
    const retryAfter = Number(last.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);

    // Another user passes independently on the same bucket.
    const cust2Order = await apiRequest<{ id: string }>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: cust2.token,
      headers: { 'Idempotency-Key': 'rl-order-2' },
      body: { restaurant_id: restaurantId, total: 200 },
    });
    const cust2Support = await apiRequest(srv.baseUrl, '/api/support/ask', {
      method: 'POST',
      token: cust2.token,
      body: { order_id: cust2Order.body.id, question: 'where is my order?' },
    });
    expect(cust2Support.status).toBe(200);

    // /api/eval/actors is excluded from rate limiting.
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const evalRes = await apiRequest(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 0, restaurants: 0, customers: 0, near: { lat: 12.9716, lng: 77.5946 } },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;
    expect(evalRes.status).toBe(201);
  });

  it('increases surge multiplier when READY unassigned orders exceed nearby online riders', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    const baseline = await computeSurgeMultiplier(12.9716, 77.5946);
    expect(baseline.multiplier).toBe(1.0);

    // Insert 4 READY unassigned orders -> demand 4 / supply 1 = ratio 4 -> multiplier 2.00.
    for (let i = 0; i < 4; i++) {
      await insertReadyOrder(customer.token, restaurant.id, `surge-${i}`);
    }

    const surged = await computeSurgeMultiplier(12.9716, 77.5946);
    expect(surged.demand).toBe(4);
    expect(surged.supply).toBe(1);
    expect(surged.multiplier).toBe(2.0);
  });

  it('serves GET /api/metrics with real Redis counter increments and no rate limit', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
    const rider = actors.riders[0];
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    const requiredKeys = [
      'offers_created',
      'offers_accepted',
      'offers_expired',
      'offers_rejected',
      'batches_created',
      'webhooks_rejected',
      'webhooks_deduped',
      'location_pings',
      'sse_clients_active',
    ];

    const beforeRes = await apiRequest<Record<string, number>>(srv.baseUrl, '/api/metrics');
    expect(beforeRes.status).toBe(200);
    for (const key of requiredKeys) {
      expect(typeof beforeRes.body[key]).toBe('number');
    }

    // Trigger location_pings and offers_accepted increments.
    const pingRes = await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 12.9718, lng: 77.5946 },
    });
    expect(pingRes.status).toBe(200);

    const orderId = await insertReadyOrder(customer.token, restaurant.id, 'metrics-order-1');
    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', NOW() + interval '30 seconds')
       RETURNING id`,
      [orderId, rider.id]
    );
    const acceptRes = await apiRequest(
      srv.baseUrl,
      `/api/riders/${rider.id}/offers/${offerInsert.rows[0].id}/accept`,
      { method: 'POST', token: rider.token }
    );
    expect(acceptRes.status).toBe(200);

    // Allow fire-and-forget HINCRBY calls to settle.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const afterRes = await apiRequest<Record<string, number>>(srv.baseUrl, '/api/metrics');
    expect(afterRes.status).toBe(200);
    expect(afterRes.body.location_pings).toBeGreaterThanOrEqual(beforeRes.body.location_pings + 1);
    expect(afterRes.body.offers_accepted).toBeGreaterThanOrEqual(beforeRes.body.offers_accepted + 1);

    // Verify /api/metrics is never rate-limited.
    const burst = await Promise.all(
      Array.from({ length: 40 }, () => apiRequest(srv.baseUrl, '/api/metrics'))
    );
    expect(burst.every((r) => r.status === 200)).toBe(true);
  });

  it('gives GET /api/riders/:id/offers its own offers_poll (600/60s) rate-limit bucket', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 0, customers: 0, rider_capacity: 2 });
    const rider = actors.riders[0];

    // Exceeding default_auth (120/60s) must NOT throttle GET /api/riders/:id/offers.
    const pollResponses = [];
    for (let i = 0; i < 130; i++) {
      pollResponses.push(
        await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/offers`, {
          token: rider.token,
        })
      );
    }
    expect(pollResponses.every((r) => r.status === 200)).toBe(true);
  });
});
