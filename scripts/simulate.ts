import crypto from 'node:crypto';

const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const RIDERS = Number.parseInt(process.env.RIDERS ?? '100', 10);
const ORDERS = Number.parseInt(process.env.ORDERS ?? '300', 10);
const DURATION_SEC = Number.parseInt(process.env.DURATION_SEC ?? '120', 10);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

const CENTER_LAT = 28.6139;
const CENTER_LNG = 77.209;

interface EvalActorResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

interface OrderResponse {
  id: string;
  status: string;
  assigned_rider_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
}

interface OffersResponse {
  offers: Array<{ offer_id: string; order_id: string }>;
}

function signWebhook(rawBody: string, secret: string, tsSec: number): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${tsSec}.`, 'utf8'), Buffer.from(rawBody, 'utf8')]))
    .digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

async function reqJson<T>(
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {}
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });
  const text = await res.text();
  let data: unknown = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, data: data as T };
}

async function main(): Promise<void> {
  const startTimeMs = Date.now();
  const stopAtMs = startTimeMs + DURATION_SEC * 1000;

  const restaurantsCount = Math.max(5, Math.min(20, Math.ceil(ORDERS / 20)));
  const customersCount = Math.max(10, Math.min(50, Math.ceil(ORDERS / 10)));

  const seed = await reqJson<EvalActorResponse>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDERS,
      restaurants: restaurantsCount,
      customers: customersCount,
      near: { lat: CENTER_LAT, lng: CENTER_LNG },
      rider_capacity: 2,
    },
  });

  if (seed.status !== 201) {
    throw new Error(`Failed to seed actors: HTTP ${seed.status} ${JSON.stringify(seed.data)}`);
  }

  const { riders, restaurants, customers } = seed.data;

  // Metrics & invariant tracking.
  let created = 0;
  let paid = 0;
  let ready = 0;
  let assigned = 0;
  let delivered = 0;
  let sseEventsReceived = 0;
  let forgedWebhookRejected = false;
  let replayedWebhookDeduped = false;
  let deliberateRejects = 0;
  let deliberateTimeouts = 0;
  let doubleAssignments = 0;
  let capacityViolations = 0;
  const retriedOrders = new Set<string>();
  const retriedOrdersSucceeded = new Set<string>();
  const assignedOrderToRider = new Map<string, string>();
  const riderActiveCount = new Map<string, number>();
  const orderInfo = new Map<string, OrderResponse>();
  const restaurantTokenByOrder = new Map<string, string>();
  const latenciesMs: number[] = [];

  for (const r of riders) {
    riderActiveCount.set(r.id, 0);
  }

  let running = true;
  const sseControllers: AbortController[] = [];

  function subscribeSse(orderId: string, customerToken: string): void {
    const controller = new AbortController();
    sseControllers.push(controller);
    (async () => {
      try {
        const res = await fetch(
          `${BASE_URL}/api/orders/${orderId}/track?token=${encodeURIComponent(customerToken)}`,
          { signal: controller.signal }
        );
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (running) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (frame.includes('data:')) {
              sseEventsReceived += 1;
            }
          }
        }
      } catch {
        // Expected on abort.
      }
    })();
  }

  // Spawn 100 rider loops.
  const riderLoops = riders.map((rider, idx) => {
    const baseLat = CENTER_LAT + ((idx % 10) - 5) * 0.002;
    const baseLng = CENTER_LNG + (Math.floor(idx / 10) - 5) * 0.002;
    let lat = baseLat;
    let lng = baseLng;
    const ignoredOfferIds = new Set<string>();

    return (async () => {
      let nextPingMs = 0;

      while (running) {
        const now = Date.now();
        if (now >= nextPingMs) {
          lat += (Math.random() - 0.5) * 0.0005;
          lng += (Math.random() - 0.5) * 0.0005;
          await reqJson(`/api/riders/${rider.id}/location`, {
            method: 'POST',
            token: rider.token,
            body: { lat, lng, heading: 90, speed: 25 },
          }).catch(() => {});
          nextPingMs = now + 5000;
        }

        const offersRes = await reqJson<OffersResponse>(`/api/riders/${rider.id}/offers`, {
          token: rider.token,
        }).catch(() => ({ status: 0, data: { offers: [] } }));

        if (offersRes.status === 200 && Array.isArray(offersRes.data.offers)) {
          for (const offer of offersRes.data.offers) {
            if (ignoredOfferIds.has(offer.offer_id)) continue;

            const elapsedSec = (Date.now() - startTimeMs) / 1000;
            if (elapsedSec <= 40 && deliberateRejects < 5) {
              deliberateRejects += 1;
              retriedOrders.add(offer.order_id);
              await reqJson(`/api/riders/${rider.id}/offers/${offer.offer_id}/reject`, {
                method: 'POST',
                token: rider.token,
              }).catch(() => {});
              continue;
            }

            if (elapsedSec <= 40 && deliberateTimeouts < 2) {
              deliberateTimeouts += 1;
              retriedOrders.add(offer.order_id);
              ignoredOfferIds.add(offer.offer_id);
              continue;
            }

            const acceptRes = await reqJson<OrderResponse>(
              `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              { method: 'POST', token: rider.token }
            ).catch(() => ({ status: 0, data: null as unknown as OrderResponse }));

            if (acceptRes.status === 200 && acceptRes.data) {
              const ord = acceptRes.data;
              const prevRider = assignedOrderToRider.get(ord.id);
              if (prevRider && prevRider !== rider.id) {
                doubleAssignments += 1;
              } else if (!prevRider) {
                assignedOrderToRider.set(ord.id, rider.id);
                assigned += 1;
              }

              if (retriedOrders.has(ord.id)) {
                retriedOrdersSucceeded.add(ord.id);
              }

              const active = (riderActiveCount.get(rider.id) ?? 0) + 1;
              riderActiveCount.set(rider.id, active);
              if (active > rider.capacity) {
                capacityViolations += 1;
              }

              // Drive pickup -> PICKED_UP -> dropoff -> DELIVERED asynchronously so loop stays responsive.
              (async () => {
                try {
                  await reqJson(`/api/riders/${rider.id}/location`, {
                    method: 'POST',
                    token: rider.token,
                    body: { lat: ord.pickup_lat, lng: ord.pickup_lng, speed: 30 },
                  });
                  const picked = await reqJson<OrderResponse>(`/api/orders/${ord.id}/status`, {
                    method: 'POST',
                    token: rider.token,
                    body: { status: 'PICKED_UP' },
                  });
                  if (picked.status === 200) {
                    await sleep(150);
                    await reqJson(`/api/riders/${rider.id}/location`, {
                      method: 'POST',
                      token: rider.token,
                      body: { lat: ord.dropoff_lat, lng: ord.dropoff_lng, speed: 25 },
                    });
                    const deliv = await reqJson<OrderResponse>(`/api/orders/${ord.id}/status`, {
                      method: 'POST',
                      token: rider.token,
                      body: { status: 'DELIVERED' },
                    });
                    if (deliv.status === 200) {
                      delivered += 1;
                    }
                  }
                } finally {
                  riderActiveCount.set(
                    rider.id,
                    Math.max(0, (riderActiveCount.get(rider.id) ?? 1) - 1)
                  );
                }
              })();
            }
          }
        }

        await sleep(500);
      }
    })();
  });

  // Create ORDERS spread across ~60% of DURATION_SEC so deliveries & retries finish inside the window.
  const spawnWindowMs = Math.max(1000, Math.floor(DURATION_SEC * 1000 * 0.6));
  const spacingMs = Math.max(10, Math.floor(spawnWindowMs / Math.max(1, ORDERS)));
  let firstOrderId: string | null = null;
  let firstCustomerToken: string | null = null;

  for (let i = 0; i < ORDERS; i++) {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const amount = 250 + (i % 10) * 50;

    const reqStart = Date.now();
    const orderRes = await reqJson<OrderResponse>('/api/orders', {
      method: 'POST',
      token: cust.token,
      headers: { 'Idempotency-Key': `sim-order-${i}-${startTimeMs}` },
      body: { restaurant_id: rest.id, total: amount },
    });
    latenciesMs.push(Date.now() - reqStart);

    if (orderRes.status === 201 || orderRes.status === 200) {
      const ord = orderRes.data;
      created += 1;
      orderInfo.set(ord.id, ord);
      restaurantTokenByOrder.set(ord.id, rest.token);

      if (i < 20) {
        subscribeSse(ord.id, cust.token);
      }

      if (i === 0) {
        firstOrderId = ord.id;
        firstCustomerToken = cust.token;
      }

      const rawBody = JSON.stringify({
        id: `sim_evt_${ord.id}`,
        type: 'payment.succeeded',
        data: { order_id: ord.id, amount },
      });
      const tsSec = Math.floor(Date.now() / 1000);
      const validSig = signWebhook(rawBody, WEBHOOK_SECRET, tsSec);

      // Test forged signature once.
      if (i === 0) {
        const forgedRes = await reqJson('/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': `t=${tsSec},v1=${'0'.repeat(64)}` },
          body: rawBody,
        });
        forgedWebhookRejected = forgedRes.status === 401;
      }

      const payRes = await reqJson('/api/payments/webhook', {
        method: 'POST',
        headers: { 'X-Signature': validSig },
        body: rawBody,
      });
      if (payRes.status === 200) {
        paid += 1;
      }

      // Test duplicate replay once.
      if (i === 0) {
        const replayRes = await reqJson<{ duplicate?: boolean }>('/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': validSig },
          body: rawBody,
        });
        replayedWebhookDeduped = replayRes.status === 200 && replayRes.data?.duplicate === true;
      }

      const readyRes = await reqJson<OrderResponse>(`/api/orders/${ord.id}/status`, {
        method: 'POST',
        token: rest.token,
        body: { status: 'READY' },
      });
      if (readyRes.status === 200) {
        ready += 1;
      }
    }

    if (spacingMs > 0) {
      await sleep(spacingMs);
    }
  }

  // Wait for remaining deliveries until DURATION_SEC elapses or all orders delivered.
  while (Date.now() < stopAtMs && delivered < ready) {
    await sleep(1000);
  }

  // Sample AI support call on the first order.
  if (firstOrderId && firstCustomerToken) {
    await reqJson('/api/support/ask', {
      method: 'POST',
      token: firstCustomerToken,
      body: { order_id: firstOrderId, question: 'where is my order?' },
    }).catch(() => {});
  }

  running = false;
  for (const ctrl of sseControllers) {
    ctrl.abort();
  }
  await Promise.allSettled(riderLoops);

  const summary = {
    created,
    paid,
    ready,
    assigned,
    delivered,
    double_assignments: doubleAssignments,
    capacity_violations: capacityViolations,
    sse_events_received: sseEventsReceived,
    forged_webhook_rejected: forgedWebhookRejected,
    replayed_webhook_deduped: replayedWebhookDeduped,
    offer_retries_succeeded: retriedOrdersSucceeded.size,
    p50_ms: percentile(latenciesMs, 50),
    p95_ms: percentile(latenciesMs, 95),
    p99_ms: percentile(latenciesMs, 99),
  };

  console.log(JSON.stringify(summary, null, 2));

  const failed =
    doubleAssignments !== 0 ||
    capacityViolations !== 0 ||
    !forgedWebhookRejected ||
    !replayedWebhookDeduped ||
    created < ORDERS;
  if (failed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Simulation failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
