import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { pool } from '../src/db/pool';
import { trackingBroker } from '../src/modules/tracking/broker';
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

interface OrderPayload {
  id: string;
  status: string;
}

interface SseMessage {
  event: string;
  data: Record<string, unknown>;
}

function createSseClient(url: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const messages: SseMessage[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';

  const ready = (async () => {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Unexpected SSE status: ${res.status}`);
    }
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-cache');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(':')) continue;
            let event = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) {
                event = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              messages.push({
                event,
                data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
              });
              for (const resolve of waiters.splice(0)) {
                resolve();
              }
            }
          }
        }
      } catch {
        // Expected on abort/close.
      }
    })();
  })();

  async function waitForCount(count: number, timeoutMs = 5000): Promise<SseMessage[]> {
    const deadline = Date.now() + timeoutMs;
    while (messages.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for ${count} SSE messages (got ${messages.length})`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return messages;
  }

  return {
    ready,
    messages,
    waitForCount,
    close: () => controller.abort(),
  };
}

describe('Phase 5: shared-subscriber SSE tracking and live ETA', () => {
  let srv: TestServer;

  beforeAll(async () => {
    await setupInfra();
    await trackingBroker.start();
    srv = await startTestServer();
  });

  beforeEach(async () => {
    await resetData();
  });

  afterAll(async () => {
    await trackingBroker.close();
    if (srv) {
      await srv.close();
    }
    await teardownInfra();
  });

  async function seedActors() {
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const res = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 1, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 } },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;
    expect(res.status).toBe(201);
    return res.body;
  }

  it('enforces 403 ownership and supports both Bearer and ?token= auth with snapshot and live updates', async () => {
    const actors = await seedActors();
    const [cust1, cust2] = actors.customers;
    const restaurant = actors.restaurants[0];
    const rider = actors.riders[0];

    const orderRes = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1.token,
      headers: { 'Idempotency-Key': 'track-1' },
      body: {
        restaurant_id: restaurant.id,
        total: 400,
        dropoff: { lat: 12.9916, lng: 77.5946 },
      },
    });
    expect(orderRes.status).toBe(201);
    const orderId = orderRes.body.id;

    // 403 ownership block for unrelated customer.
    const forbidden = await apiRequest<{ error: { code: string } }>(
      srv.baseUrl,
      `/api/orders/${orderId}/track`,
      { token: cust2.token }
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    // Connect client 1 with Bearer header and client 2 with ?token=.
    const clientBearer = createSseClient(`${srv.baseUrl}/api/orders/${orderId}/track`, {
      Authorization: `Bearer ${cust1.token}`,
    });
    const clientQuery = createSseClient(
      `${srv.baseUrl}/api/orders/${orderId}/track?token=${encodeURIComponent(cust1.token)}`
    );

    await Promise.all([clientBearer.ready, clientQuery.ready]);

    const snap1 = (await clientBearer.waitForCount(1))[0];
    const snap2 = (await clientQuery.waitForCount(1))[0];
    expect(snap1.event).toBe('snapshot');
    expect(snap1.data.status).toBe('PLACED');
    expect(typeof snap1.data.eta_seconds).toBe('number');
    expect(snap2.event).toBe('snapshot');
    expect(trackingBroker.getActiveClientCount()).toBe(2);

    // Transition PLACED -> ACCEPTED -> READY to trigger live status update event.
    await pool.query(
      "UPDATE orders SET payment_status = 'PAID', paid_at = NOW() WHERE id = $1",
      [orderId]
    );
    await apiRequest(srv.baseUrl, `/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });

    await clientBearer.waitForCount(2);
    const statusUpdate = clientBearer.messages[1];
    expect(statusUpdate.event).toBe('update');
    expect(statusUpdate.data.type).toBe('STATUS_CHANGED');
    expect(statusUpdate.data.to_status).toBe('ACCEPTED');

    // Assign rider and mark PICKED_UP; verify moving rider closer decreases ETA.
    await pool.query(
      "UPDATE orders SET status = 'PICKED_UP', picked_up_at = NOW(), assigned_rider_id = $1 WHERE id = $2",
      [rider.id, orderId]
    );
    await redis.sadd(riderOrdersKey(rider.id), orderId);
    await redis.hset(riderMetaKey(rider.id), 'active_orders', '1');

    // Ping 1: far from dropoff (12.9916).
    await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 12.9716, lng: 77.5946 },
    });
    await clientBearer.waitForCount(3);
    const locUpdate1 = clientBearer.messages[2];
    expect(locUpdate1.data.type).toBe('RIDER_LOCATION');
    const eta1 = Number(locUpdate1.data.eta_seconds);

    // Ping 2: much closer to dropoff (12.9916).
    await apiRequest(srv.baseUrl, `/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 12.9896, lng: 77.5946 },
    });
    await clientBearer.waitForCount(4);
    const locUpdate2 = clientBearer.messages[3];
    const eta2 = Number(locUpdate2.data.eta_seconds);
    expect(eta2).toBeLessThan(eta1);

    // Disconnect both clients and verify cleanup from broker map.
    clientBearer.close();
    clientQuery.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(trackingBroker.getActiveClientCount()).toBe(0);
    expect(trackingBroker.getActiveOrderCount()).toBe(0);
  });
});
