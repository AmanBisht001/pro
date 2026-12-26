import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { pool } from '../src/db/pool';
import { flushLocationHistory } from '../src/modules/locations/historyFlusher';
import { sweepOfflineRiders } from '../src/modules/locations/sweeper';
import { redis } from '../src/redis/client';
import { REDIS_KEYS, riderMetaKey } from '../src/redis/keys';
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

describe('Phase 3: Redis GEO location ingestion, history flusher, and 60s sweeper', () => {
  let srv: TestServer;

  beforeAll(async () => {
    await setupInfra();
    srv = await startTestServer();
  });

  beforeEach(async () => {
    await resetData();
  });

  afterAll(async () => {
    if (srv) {
      await srv.close();
    }
    await teardownInfra();
  });

  async function seedActors(ridersCount: number) {
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const res = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: {
        riders: ridersCount,
        restaurants: 0,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;
    expect(res.status).toBe(201);
    return res.body;
  }

  it('returns 403 when updating another rider location or called by a customer', async () => {
    const actors = await seedActors(2);
    const [rider1, rider2] = actors.riders;
    const customer = actors.customers[0];

    const wrongRider = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/riders/${rider2.id}/location`,
      {
        method: 'POST',
        token: rider1.token,
        body: { lat: 12.9716, lng: 77.5946 },
      }
    );
    expect(wrongRider.status).toBe(403);
    expect(wrongRider.body.error.code).toBe('FORBIDDEN');

    const custAttempt = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/riders/${rider1.id}/location`,
      {
        method: 'POST',
        token: customer.token,
        body: { lat: 12.9716, lng: 77.5946 },
      }
    );
    expect(custAttempt.status).toBe(403);
    expect(custAttempt.body.error.code).toBe('FORBIDDEN');
  });

  it('orders 5 riders accurately via Redis GEOSEARCH (lng lat)', async () => {
    const actors = await seedActors(5);
    const baseLat = 12.9716;
    const baseLng = 77.5946;

    // Place riders at increasing northward offsets: ~110m, ~550m, ~1.1km, ~2.2km, ~3.3km.
    const offsets = [0.001, 0.005, 0.01, 0.02, 0.03];
    for (let i = 0; i < 5; i++) {
      const res = await apiRequest(srv.baseUrl, `/api/riders/${actors.riders[i].id}/location`, {
        method: 'POST',
        token: actors.riders[i].token,
        body: { lat: baseLat + offsets[i], lng: baseLng, heading: 90, speed: 20 },
      });
      expect(res.status).toBe(200);
    }

    const nearest = await redis.geosearch(
      REDIS_KEYS.ridersGeo,
      'FROMLONLAT',
      baseLng,
      baseLat,
      'BYRADIUS',
      5,
      'km',
      'ASC',
      'COUNT',
      5
    );
    expect(nearest).toEqual(actors.riders.map((r) => r.id));
  });

  it('does not mutate Postgres last_seen_at on repeated ONLINE pings and preserves capacity/active_orders', async () => {
    const actors = await seedActors(1);
    const rider = actors.riders[0];

    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = $1', [rider.id]);
    await redis.hset(riderMetaKey(rider.id), 'active_orders', '1', 'capacity', '2');

    const beforeRow = await pool.query<{ last_seen_at: Date }>(
      'SELECT last_seen_at FROM riders WHERE id = $1',
      [rider.id]
    );
    const beforeMs = beforeRow.rows[0].last_seen_at.getTime();

    await new Promise((resolve) => setTimeout(resolve, 50));

    for (let i = 0; i < 3; i++) {
      const res = await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: { lat: 12.9716 + i * 0.0001, lng: 77.5946 },
      });
      expect(res.status).toBe(200);
    }

    const afterRow = await pool.query<{ last_seen_at: Date }>(
      'SELECT last_seen_at FROM riders WHERE id = $1',
      [rider.id]
    );
    expect(afterRow.rows[0].last_seen_at.getTime()).toBe(beforeMs);

    const meta = await redis.hgetall(riderMetaKey(rider.id));
    expect(meta.capacity).toBe('2');
    expect(meta.active_orders).toBe('1');
    expect(meta.status).toBe('ONLINE');
  });

  it('flushes sampled breadcrumbs (>50m) into rider_location_history', async () => {
    const actors = await seedActors(1);
    const rider = actors.riders[0];

    // Ping 1: initial breadcrumb sampled.
    await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 12.9716, lng: 77.5946 },
    });

    // Ping 2: tiny move (~1m) within 10s -> NOT sampled.
    await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 12.97161, lng: 77.5946 },
    });

    // Ping 3: ~220m move -> sampled.
    await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 12.9736, lng: 77.5946 },
    });

    const flushed = await flushLocationHistory(500);
    expect(flushed).toBe(2);

    const rows = await pool.query<{ rider_id: string }>(
      'SELECT rider_id FROM rider_location_history WHERE rider_id = $1 ORDER BY id ASC',
      [rider.id]
    );
    expect(rows.rows).toHaveLength(2);
    expect(await redis.llen(REDIS_KEYS.riderHistoryBuffer)).toBe(0);
  });

  it('sweeps silent riders after 60s atomically while keeping active riders ONLINE', async () => {
    const actors = await seedActors(2);
    const [silentRider, activeRider] = actors.riders;

    const nowMs = Date.now();
    await redis.zadd(REDIS_KEYS.ridersLastSeen, nowMs - 65_000, silentRider.id);
    await redis.zadd(REDIS_KEYS.ridersLastSeen, nowMs - 10_000, activeRider.id);

    const evicted = await sweepOfflineRiders(nowMs);
    expect(evicted).toEqual([silentRider.id]);

    // Silent rider removed from GEO + last_seen, marked OFFLINE in Redis & Postgres.
    expect(await redis.zscore(REDIS_KEYS.ridersLastSeen, silentRider.id)).toBeNull();
    expect((await redis.geopos(REDIS_KEYS.ridersGeo, silentRider.id))[0]).toBeNull();
    expect(await redis.hget(riderMetaKey(silentRider.id), 'status')).toBe('OFFLINE');

    // Active rider untouched.
    expect(await redis.zscore(REDIS_KEYS.ridersLastSeen, activeRider.id)).not.toBeNull();
    expect((await redis.geopos(REDIS_KEYS.ridersGeo, activeRider.id))[0]).not.toBeNull();
    expect(await redis.hget(riderMetaKey(activeRider.id), 'status')).toBe('ONLINE');

    const dbRows = await pool.query<{ id: string; status: string }>(
      'SELECT id, status FROM riders WHERE id = ANY($1::uuid[])',
      [[silentRider.id, activeRider.id]]
    );
    const byId = new Map(dbRows.rows.map((row) => [row.id, row.status]));
    expect(byId.get(silentRider.id)).toBe('OFFLINE');
    expect(byId.get(activeRider.id)).toBe('ONLINE');
  });
});
