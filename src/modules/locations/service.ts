import { pool } from '../../db/pool';
import { AppError } from '../../middleware/errorHandler';
import { redis } from '../../redis/client';
import {
  orderEventsChannel,
  REDIS_KEYS,
  riderHistoryLastKey,
  riderMetaKey,
  riderOrdersKey,
} from '../../redis/keys';
import { incrementMetric } from '../../redis/metrics';
import type { OrderStatus } from '../orders/mapper';
import { wakeWaitingOrders } from '../orders/service';
import { computeOrderEtaSeconds, haversineMeters } from '../tracking/eta';
import type { UpdateLocationInput } from './schemas';

const HISTORY_SAMPLE_DISTANCE_METERS = 50;
const HISTORY_SAMPLE_INTERVAL_MS = 10000;

export interface LocationUpdateResult {
  ok: true;
  rider_id: string;
  status: 'ONLINE';
  updated_at_ms: number;
  sampled: boolean;
  active_orders_notified: number;
}

export async function updateRiderLocation(
  riderId: string,
  input: UpdateLocationInput,
  nowMs = Date.now()
): Promise<LocationUpdateResult> {
  const metaKey = riderMetaKey(riderId);
  const priorStatus = await redis.hget(metaKey, 'status');
  const transitioningOnline = priorStatus !== 'ONLINE';

  let seededCapacity: number | null = null;
  let seededActiveOrders: number | null = null;

  // ZERO Postgres write when already ONLINE; only update DB when transitioning to ONLINE.
  if (transitioningOnline) {
    const dbRes = await pool.query<{ id: string; capacity: number; active_orders: number }>(
      `UPDATE riders
       SET status = 'ONLINE',
           last_lat = $2,
           last_lng = $3,
           last_seen_at = NOW()
       WHERE id = $1
       RETURNING id, capacity, active_orders`,
      [riderId, input.lat, input.lng]
    );
    const rider = dbRes.rows[0];
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }
    seededCapacity = Number(rider.capacity);
    seededActiveOrders = Number(rider.active_orders);
  }

  const metaFields: Record<string, string> = {
    lat: String(input.lat),
    lng: String(input.lng),
    updated_at_ms: String(nowMs),
    status: 'ONLINE',
    heading: String(input.heading ?? 0),
    speed: String(input.speed ?? 0),
  };

  // Preserve capacity and active_orders when already ONLINE; initialize only on transition.
  if (seededCapacity !== null && seededActiveOrders !== null) {
    metaFields.capacity = String(seededCapacity);
    metaFields.active_orders = String(seededActiveOrders);
  }

  const pipeline = redis.pipeline();
  // Redis GEO argument order: lng lat member.
  pipeline.geoadd(REDIS_KEYS.ridersGeo, input.lng, input.lat, riderId);
  pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
  pipeline.hset(metaKey, metaFields);

  // Breadcrumb sampling: >50m or >10s from last sampled point.
  const lastKey = riderHistoryLastKey(riderId);
  const [lastLatRaw, lastLngRaw, lastRecordedMsRaw] = await redis.hmget(
    lastKey,
    'lat',
    'lng',
    'recorded_at_ms'
  );

  let shouldSample = true;
  if (lastLatRaw !== null && lastLngRaw !== null && lastRecordedMsRaw !== null) {
    const lastLat = Number(lastLatRaw);
    const lastLng = Number(lastLngRaw);
    const lastMs = Number(lastRecordedMsRaw);
    const distMeters = haversineMeters(
      { lat: lastLat, lng: lastLng },
      { lat: input.lat, lng: input.lng }
    );
    const elapsedMs = nowMs - lastMs;
    shouldSample =
      distMeters > HISTORY_SAMPLE_DISTANCE_METERS || elapsedMs > HISTORY_SAMPLE_INTERVAL_MS;
  }

  if (shouldSample) {
    pipeline.rpush(
      REDIS_KEYS.riderHistoryBuffer,
      JSON.stringify({
        rider_id: riderId,
        lat: input.lat,
        lng: input.lng,
        recorded_at: new Date(nowMs).toISOString(),
      })
    );
    pipeline.hset(lastKey, {
      lat: String(input.lat),
      lng: String(input.lng),
      recorded_at_ms: String(nowMs),
    });
  }

  const pipeResults = await pipeline.exec();
  if (pipeResults) {
    for (const [err] of pipeResults) {
      if (err) {
        throw err;
      }
    }
  }

  incrementMetric('location_pings');

  if (transitioningOnline) {
    await wakeWaitingOrders(riderId);
  }

  const activeOrderIds = await redis.smembers(riderOrdersKey(riderId));
  if (activeOrderIds.length > 0) {
    const orderRows = await pool.query<{
      id: string;
      status: OrderStatus;
      prep_time_sec: number;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
    }>(
      `SELECT id, status, prep_time_sec, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       FROM orders
       WHERE id = ANY($1::uuid[])`,
      [activeOrderIds]
    );

    const pubPipeline = redis.pipeline();
    const timestamp = new Date(nowMs).toISOString();

    for (const order of orderRows.rows) {
      const etaSeconds = computeOrderEtaSeconds({
        status: order.status,
        prepTimeSec: Number(order.prep_time_sec),
        pickup: { lat: Number(order.pickup_lat), lng: Number(order.pickup_lng) },
        dropoff: { lat: Number(order.dropoff_lat), lng: Number(order.dropoff_lng) },
        riderLocation: { lat: input.lat, lng: input.lng },
      });

      pubPipeline.publish(
        orderEventsChannel(order.id),
        JSON.stringify({
          type: 'RIDER_LOCATION',
          order_id: order.id,
          rider_id: riderId,
          lat: input.lat,
          lng: input.lng,
          heading: input.heading ?? 0,
          speed: input.speed ?? 0,
          eta_seconds: etaSeconds,
          timestamp,
        })
      );
    }

    await pubPipeline.exec();
  }

  return {
    ok: true,
    rider_id: riderId,
    status: 'ONLINE',
    updated_at_ms: nowMs,
    sampled: shouldSample,
    active_orders_notified: activeOrderIds.length,
  };
}
