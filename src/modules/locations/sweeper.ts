import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { pool } from '../../db/pool';
import { redis } from '../../redis/client';
import { REDIS_KEYS } from '../../redis/keys';

// Atomically verify ZSCORE <= cutoff before removing from riders:geo, riders:last_seen,
// and marking rider:meta:<id>.status = OFFLINE so a concurrent heartbeat is never clobbered.
const SWEEP_OFFLINE_LUA = `
local cutoff = tonumber(ARGV[1])
local candidates = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
local evicted = {}
for _, riderId in ipairs(candidates) do
  local score = tonumber(redis.call('ZSCORE', KEYS[2], riderId))
  if score and score <= cutoff then
    redis.call('ZREM', KEYS[1], riderId)
    redis.call('ZREM', KEYS[2], riderId)
    redis.call('HSET', 'rider:meta:' .. riderId, 'status', 'OFFLINE')
    table.insert(evicted, riderId)
  end
end
return evicted
`;

let sweeperTimer: NodeJS.Timeout | null = null;
let sweeperInFlight = false;

export async function sweepOfflineRiders(nowMs = Date.now()): Promise<string[]> {
  const cutoffMs = nowMs - env.RIDER_OFFLINE_SEC * 1000;

  const rawEvicted = await redis.eval(
    SWEEP_OFFLINE_LUA,
    2,
    REDIS_KEYS.ridersGeo,
    REDIS_KEYS.ridersLastSeen,
    String(cutoffMs)
  );

  const evictedIds = Array.isArray(rawEvicted) ? rawEvicted.map((id) => String(id)) : [];
  if (evictedIds.length === 0) {
    return [];
  }

  await pool.query(
    `UPDATE riders
     SET status = 'OFFLINE'
     WHERE id = ANY($1::uuid[])`,
    [evictedIds]
  );

  logger.info({ evictedCount: evictedIds.length }, 'Swept offline riders');
  return evictedIds;
}

export function startOfflineSweeper(intervalMs = 5000): void {
  if (sweeperTimer) {
    return;
  }

  sweeperTimer = setInterval(() => {
    if (sweeperInFlight) {
      return;
    }
    sweeperInFlight = true;
    sweepOfflineRiders()
      .catch((err) => {
        logger.error({ err }, 'Offline rider sweep failed');
      })
      .finally(() => {
        sweeperInFlight = false;
      });
  }, intervalMs);
  sweeperTimer.unref();
}

export function stopOfflineSweeper(): void {
  if (sweeperTimer) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }
}
