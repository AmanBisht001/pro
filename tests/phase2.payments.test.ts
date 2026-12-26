import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { pool } from '../src/db/pool';
import { signWebhookPayload } from '../src/modules/payments/signature';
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
  payment_status: string;
  total: number;
}

describe('Phase 2: HMAC payment webhook with replay and amount checks', () => {
  let srv: TestServer;
  let customerToken: string;
  let restaurantId: string;
  let restaurantToken: string;
  let orderId: string;

  beforeAll(async () => {
    await setupInfra();
    srv = await startTestServer();
  });

  beforeEach(async () => {
    await resetData();
    const originalFlag = env.ENABLE_EVAL_HOOKS;
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = 'true';
    const actors = await apiRequest<EvalPayload>(srv.baseUrl, '/api/eval/actors', {
      method: 'POST',
      body: { riders: 0, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 } },
    });
    (env as { ENABLE_EVAL_HOOKS: 'true' | 'false' }).ENABLE_EVAL_HOOKS = originalFlag;

    customerToken = actors.body.customers[0].token;
    restaurantId = actors.body.restaurants[0].id;
    restaurantToken = actors.body.restaurants[0].token;

    const orderRes = await apiRequest<OrderPayload>(srv.baseUrl, '/api/orders', {
      method: 'POST',
      token: customerToken,
      headers: { 'Idempotency-Key': 'pay-order-1' },
      body: { restaurant_id: restaurantId, total: 1250 },
    });
    expect(orderRes.status).toBe(201);
    orderId = orderRes.body.id;
  });

  afterAll(async () => {
    if (srv) {
      await srv.close();
    }
    await teardownInfra();
  });

  function sendWebhook(rawBody: string, signature?: string) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (signature !== undefined) {
      headers['X-Signature'] = signature;
    }
    return apiRequest(srv.baseUrl, '/api/payments/webhook', {
      method: 'POST',
      headers,
      body: rawBody,
    });
  }

  it('auto-accepts PLACED order on valid webhook, dedupes replay, and keeps manual ACCEPTED idempotent', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: 'evt_valid_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1250 },
    });
    const sig = signWebhookPayload(Buffer.from(rawBody, 'utf8'), env.PAYMENT_WEBHOOK_SECRET, nowSec);

    const res1 = await sendWebhook(rawBody, sig);
    expect(res1.status).toBe(200);
    expect(res1.body).toEqual({
      received: true,
      duplicate: false,
      order_id: orderId,
      order_status: 'ACCEPTED',
    });

    const eventsAfterFirst = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM order_events WHERE order_id = $1',
      [orderId]
    );
    expect(Number(eventsAfterFirst.rows[0].count)).toBe(2);

    // Duplicate event replay returns 200 with zero extra order_events.
    const resDup = await sendWebhook(rawBody, sig);
    expect(resDup.status).toBe(200);
    expect(resDup.body).toEqual({
      received: true,
      duplicate: true,
    });

    const eventsAfterDup = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM order_events WHERE order_id = $1',
      [orderId]
    );
    expect(Number(eventsAfterDup.rows[0].count)).toBe(2);

    // Manual ACCEPTED after webhook returns idempotent 200 with zero extra order_events.
    const manualAccept = await apiRequest<OrderPayload>(
      srv.baseUrl,
      `/api/orders/${orderId}/status`,
      {
        method: 'POST',
        token: restaurantToken,
        body: { status: 'ACCEPTED' },
      }
    );
    expect(manualAccept.status).toBe(200);
    expect(manualAccept.body.status).toBe('ACCEPTED');
    expect(manualAccept.body.payment_status).toBe('PAID');

    const eventsAfterManual = await pool.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM order_events WHERE order_id = $1',
      [orderId]
    );
    expect(Number(eventsAfterManual.rows[0].count)).toBe(2);
  });

  it('rejects missing, malformed, forged, wrong-secret, tampered-whitespace, stale, and future signatures', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: 'evt_sig_test',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1250 },
    });
    const validSig = signWebhookPayload(
      Buffer.from(rawBody, 'utf8'),
      env.PAYMENT_WEBHOOK_SECRET,
      nowSec
    );

    // Missing header.
    const missing = await sendWebhook(rawBody);
    expect(missing.status).toBe(401);
    expect((missing.body as { error: { code: string } }).error.code).toBe(
      'INVALID_WEBHOOK_SIGNATURE'
    );

    // Malformed t.
    const malformedT = await sendWebhook(rawBody, `t=abc,v1=${'0'.repeat(64)}`);
    expect(malformedT.status).toBe(401);
    expect((malformedT.body as { error: { code: string } }).error.code).toBe(
      'INVALID_WEBHOOK_SIGNATURE'
    );

    // Forged signature.
    const forged = await sendWebhook(rawBody, `t=${nowSec},v1=${'a'.repeat(64)}`);
    expect(forged.status).toBe(401);
    expect((forged.body as { error: { code: string } }).error.code).toBe(
      'INVALID_WEBHOOK_SIGNATURE'
    );

    // Wrong secret.
    const wrongSecretSig = signWebhookPayload(
      Buffer.from(rawBody, 'utf8'),
      'wrong_secret_value',
      nowSec
    );
    const wrongSecret = await sendWebhook(rawBody, wrongSecretSig);
    expect(wrongSecret.status).toBe(401);
    expect((wrongSecret.body as { error: { code: string } }).error.code).toBe(
      'INVALID_WEBHOOK_SIGNATURE'
    );

    // Tampered single whitespace byte.
    const tampered = await sendWebhook(`${rawBody} `, validSig);
    expect(tampered.status).toBe(401);
    expect((tampered.body as { error: { code: string } }).error.code).toBe(
      'INVALID_WEBHOOK_SIGNATURE'
    );

    // Stale timestamp (> 300s).
    const staleTs = nowSec - (env.WEBHOOK_MAX_SKEW_SEC + 10);
    const staleSig = signWebhookPayload(
      Buffer.from(rawBody, 'utf8'),
      env.PAYMENT_WEBHOOK_SECRET,
      staleTs
    );
    const stale = await sendWebhook(rawBody, staleSig);
    expect(stale.status).toBe(401);
    expect((stale.body as { error: { code: string } }).error.code).toBe(
      'STALE_WEBHOOK_TIMESTAMP'
    );

    // Future timestamp (> 300s).
    const futureTs = nowSec + (env.WEBHOOK_MAX_SKEW_SEC + 10);
    const futureSig = signWebhookPayload(
      Buffer.from(rawBody, 'utf8'),
      env.PAYMENT_WEBHOOK_SECRET,
      futureTs
    );
    const future = await sendWebhook(rawBody, futureSig);
    expect(future.status).toBe(401);
    expect((future.body as { error: { code: string } }).error.code).toBe(
      'STALE_WEBHOOK_TIMESTAMP'
    );
  });

  it('returns 422 AMOUNT_MISMATCH and records nothing when amount differs from order total', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: 'evt_mismatch_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1249 },
    });
    const sig = signWebhookPayload(Buffer.from(rawBody, 'utf8'), env.PAYMENT_WEBHOOK_SECRET, nowSec);

    const res = await sendWebhook(rawBody, sig);
    expect(res.status).toBe(422);
    expect((res.body as { error: { code: string } }).error.code).toBe('AMOUNT_MISMATCH');

    const stored = await pool.query<{ event_id: string }>(
      'SELECT event_id FROM processed_webhooks WHERE event_id = $1',
      ['evt_mismatch_1']
    );
    expect(stored.rows).toHaveLength(0);

    const orderRow = await pool.query<{ status: string; payment_status: string }>(
      'SELECT status, payment_status FROM orders WHERE id = $1',
      [orderId]
    );
    expect(orderRow.rows[0]).toEqual({ status: 'PLACED', payment_status: 'PENDING' });
  });
});
