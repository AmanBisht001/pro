import type { PoolClient } from 'pg';
import { env } from '../../config/env';
import { pool } from '../../db/pool';
import { redis } from '../../redis/client';
import { REDIS_KEYS, riderMetaKey } from '../../redis/keys';

export interface SurgeInfo {
  cellLat: number;
  cellLng: number;
  demand: number;
  supply: number;
  multiplier: number;
}

export function getSurgeCell(lat: number, lng: number): { cellLat: number; cellLng: number } {
  return {
    cellLat: Math.round(lat * 100) / 100,
    cellLng: Math.round(lng * 100) / 100,
  };
}

export function multiplierFromRatio(demand: number, supply: number): number {
  if (demand <= 0) {
    return 1.0;
  }
  const ratio = supply <= 0 ? Number.POSITIVE_INFINITY : demand / supply;
  if (ratio <= 1) {
    return 1.0;
  }
  if (ratio <= 2) {
    return 1.25;
  }
  if (ratio <= 3) {
    return 1.5;
  }
  return 2.0;
}

export async function computeSurgeMultiplier(
  lat: number,
  lng: number,
  client?: PoolClient
): Promise<SurgeInfo> {
  const { cellLat, cellLng } = getSurgeCell(lat, lng);
  const db = client ?? pool;

  const demandResult = await db.query<{ count: string }>(
    `SELECT COUNT(*) AS count
     FROM orders
     WHERE status = 'READY'
       AND assigned_rider_id IS NULL
       AND pickup_lat BETWEEN $1 - 0.015 AND $1 + 0.015
       AND pickup_lng BETWEEN $2 - 0.015 AND $2 + 0.015`,
    [cellLat, cellLng]
  );
  const demand = Number.parseInt(demandResult.rows[0]?.count ?? '0', 10);

  const candidatesRaw = await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    cellLng,
    cellLat,
    'BYRADIUS',
    3,
    'km'
  );
  const candidates = candidatesRaw.map((item) => String(item));

  let supply = 0;
  if (candidates.length > 0) {
    const cutoffMs = Date.now() - env.RIDER_OFFLINE_SEC * 1000;
    const scores = await redis.zmscore(REDIS_KEYS.ridersLastSeen, ...candidates);

    const freshCandidates: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const rawScore = scores[i];
      if (rawScore !== null && Number(rawScore) >= cutoffMs) {
        freshCandidates.push(candidates[i]);
      }
    }

    if (freshCandidates.length > 0) {
      const pipeline = redis.pipeline();
      for (const riderId of freshCandidates) {
        pipeline.hmget(riderMetaKey(riderId), 'status', 'active_orders', 'capacity');
      }
      const metaResults = await pipeline.exec();
      if (metaResults) {
        for (const [err, value] of metaResults) {
          if (err || !Array.isArray(value)) {
            continue;
          }
          const status = value[0];
          const activeOrders = Number(value[1] ?? 0);
          const capacity = Number(value[2] ?? 0);
          if (status === 'ONLINE' && capacity > 0 && activeOrders < capacity) {
            supply += 1;
          }
        }
      }
    }
  }

  return {
    cellLat,
    cellLng,
    demand,
    supply,
    multiplier: multiplierFromRatio(demand, supply),
  };
}
