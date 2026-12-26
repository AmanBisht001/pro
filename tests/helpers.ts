import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { closeRedis, redis } from '../src/redis/client';

export interface TestServer {
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startTestServer(): Promise<TestServer> {
  const app = createApp();
  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    srv.on('error', reject);
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export async function setupInfra(): Promise<void> {
  await runMigrations();
  await redis.ping();
}

export async function resetData(): Promise<void> {
  await pool.query(`
    TRUNCATE TABLE
      rider_location_history,
      outbox_events,
      processed_webhooks,
      dispatch_offers,
      order_events,
      orders,
      riders,
      restaurants,
      users
    RESTART IDENTITY CASCADE
  `);
  await redis.flushdb();
}

export async function teardownInfra(): Promise<void> {
  await closeRedis();
  await closePool();
}

export async function apiRequest<T = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {}
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };

  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });

  const text = await res.text();
  let parsed: unknown = text;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  return {
    status: res.status,
    body: parsed as T,
    headers: res.headers,
  };
}
