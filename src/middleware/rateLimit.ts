import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { redis } from '../redis/client';
import { rateLimitKey } from '../redis/keys';
import { AppError } from './errorHandler';

export type RateLimitBucket = 'location' | 'orders' | 'offers_poll' | 'support' | 'default_auth';

export const RATE_LIMITS: Record<RateLimitBucket, { limit: number; windowSec: number }> = {
  location: { limit: 120, windowSec: 60 },
  orders: { limit: 600, windowSec: 60 },
  offers_poll: { limit: 600, windowSec: 60 },
  support: { limit: 30, windowSec: 60 },
  default_auth: { limit: 120, windowSec: 60 },
};

// Atomic Redis sliding-window ZSET rate limiter.
// Returns { allowed (1|0), retryAfterSec }.
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

local windowStart = nowMs - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)
local current = redis.call('ZCARD', key)

if current >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retryMs = windowMs
  if oldest and #oldest >= 2 then
    retryMs = math.max(1000, windowMs - (nowMs - tonumber(oldest[2])))
  end
  redis.call('PEXPIRE', key, windowMs)
  return {0, math.ceil(retryMs / 1000)}
end

redis.call('ZADD', key, nowMs, member)
redis.call('PEXPIRE', key, windowMs)
return {1, 0}
`;

export async function checkSlidingWindowLimit(params: {
  bucket: RateLimitBucket;
  actorId: string;
  limit?: number;
  windowSec?: number;
  nowMs?: number;
}): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const defaults = RATE_LIMITS[params.bucket];
  const limit = params.limit ?? defaults.limit;
  const windowSec = params.windowSec ?? defaults.windowSec;
  const nowMs = params.nowMs ?? Date.now();
  const windowMs = windowSec * 1000;
  const key = rateLimitKey(params.bucket, params.actorId);
  const member = `${nowMs}-${crypto.randomUUID()}`;

  const raw = (await redis.eval(
    SLIDING_WINDOW_LUA,
    1,
    key,
    String(nowMs),
    String(windowMs),
    String(limit),
    member
  )) as [number | string, number | string];

  const allowed = Number(raw[0]) === 1;
  const retryAfterSec = Math.max(1, Math.ceil(Number(raw[1]) || 1));
  return { allowed, retryAfterSec };
}

export function resolveRateLimitBucket(req: Request): RateLimitBucket | null {
  const fullPath = `${req.baseUrl}${req.path}`;

  if (
    fullPath === '/health' ||
    fullPath === '/api/metrics' ||
    fullPath === '/docs' ||
    fullPath.startsWith('/docs/') ||
    fullPath.startsWith('/api/eval') ||
    fullPath === '/api/payments/webhook'
  ) {
    return null;
  }

  if (req.method === 'POST' && /^\/api\/riders\/[^/]+\/location$/.test(fullPath)) {
    return 'location';
  }
  if (req.method === 'GET' && /^\/api\/riders\/[^/]+\/offers$/.test(fullPath)) {
    return 'offers_poll';
  }
  if (fullPath === '/api/orders' || fullPath.startsWith('/api/orders/')) {
    return 'orders';
  }
  if (fullPath === '/api/support/ask') {
    return 'support';
  }

  return 'default_auth';
}

export function rateLimit(forcedBucket?: RateLimitBucket) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const bucket = forcedBucket ?? resolveRateLimitBucket(req);
    if (!bucket || !req.user) {
      next();
      return;
    }

    // Key strictly per authenticated actor (rider_id ?? sub), NEVER global IP.
    const actorId = req.user.rider_id ?? req.user.sub;

    try {
      const result = await checkSlidingWindowLimit({ bucket, actorId });
      if (!result.allowed) {
        res.setHeader('Retry-After', String(result.retryAfterSec));
        next(
          new AppError(
            429,
            'RATE_LIMIT_EXCEEDED',
            `Rate limit exceeded for ${bucket}; retry after ${result.retryAfterSec}s`
          )
        );
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
