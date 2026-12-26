import { logger } from '../../config/logger';
import { pool } from '../../db/pool';
import { redis } from '../../redis/client';
import { REDIS_KEYS } from '../../redis/keys';

interface BufferedLocation {
  rider_id: string;
  lat: number;
  lng: number;
  recorded_at: string;
}

let flusherTimer: NodeJS.Timeout | null = null;
let flusherInFlight = false;

export async function flushLocationHistory(batchSize = 500): Promise<number> {
  const rawItems = await redis.lpop(REDIS_KEYS.riderHistoryBuffer, batchSize);
  if (!rawItems || rawItems.length === 0) {
    return 0;
  }

  const parsed: BufferedLocation[] = [];
  for (const raw of rawItems) {
    try {
      const item = JSON.parse(raw) as Partial<BufferedLocation>;
      if (
        typeof item.rider_id === 'string' &&
        typeof item.lat === 'number' &&
        Number.isFinite(item.lat) &&
        typeof item.lng === 'number' &&
        Number.isFinite(item.lng) &&
        typeof item.recorded_at === 'string'
      ) {
        parsed.push({
          rider_id: item.rider_id,
          lat: item.lat,
          lng: item.lng,
          recorded_at: item.recorded_at,
        });
      } else {
        logger.warn({ raw }, 'Dropping malformed rider location history entry');
      }
    } catch {
      logger.warn({ raw }, 'Dropping unparseable rider location history entry');
    }
  }

  if (parsed.length === 0) {
    return 0;
  }

  const values: unknown[] = [];
  const placeholders: string[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const base = i * 4;
    placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
    values.push(parsed[i].rider_id, parsed[i].lat, parsed[i].lng, parsed[i].recorded_at);
  }

  try {
    await pool.query(
      `INSERT INTO rider_location_history (rider_id, lat, lng, recorded_at)
       VALUES ${placeholders.join(', ')}`,
      values
    );
  } catch (err) {
    // Re-queue raw entries at the head of the buffer so breadcrumbs are not silently lost.
    try {
      await redis.lpush(REDIS_KEYS.riderHistoryBuffer, ...rawItems.slice().reverse());
    } catch (requeueErr) {
      logger.error({ err: requeueErr }, 'Failed to requeue rider location history entries');
    }
    throw err;
  }

  return parsed.length;
}

export function startHistoryFlusher(intervalMs = 10000): void {
  if (flusherTimer) {
    return;
  }

  flusherTimer = setInterval(() => {
    if (flusherInFlight) {
      return;
    }
    flusherInFlight = true;
    flushLocationHistory(500)
      .catch((err) => {
        logger.error({ err }, 'Rider location history flush failed');
      })
      .finally(() => {
        flusherInFlight = false;
      });
  }, intervalMs);
  flusherTimer.unref();
}

export function stopHistoryFlusher(): void {
  if (flusherTimer) {
    clearInterval(flusherTimer);
    flusherTimer = null;
  }
}
