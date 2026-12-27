import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { pool, withTransaction } from '../../db/pool';
import { AppError } from '../../middleware/errorHandler';
import { redis } from '../../redis/client';
import { REDIS_KEYS, riderMetaKey, riderOrdersKey } from '../../redis/keys';
import { incrementMetric } from '../../redis/metrics';
import { mapOrder, type OrderDto, type OrderRow } from '../orders/mapper';
import { publishOrderEvent } from '../orders/service';
import { evaluateBatchDetour } from './batching';
import { enqueueDispatchOrder, enqueueOfferTimeout } from './queue';
import { computeSurgeMultiplier } from './surge';

const SEARCH_RADII_KM = [3, 6, 12, 25];
export const MAX_DISPATCH_RETRIES = 12;
export const MAX_DISPATCH_RETRY_AGE_MS = 15 * 60 * 1000;

interface CandidateRider {
  riderId: string;
  distanceMeters: number;
}

interface LockedRiderRow {
  id: string;
  capacity: number;
  active_orders: number;
  status: string;
  last_lat: number | null;
  last_lng: number | null;
}

interface PgError {
  code?: string;
}

export interface PendingOfferSummary {
  offer_id: string;
  order_id: string;
}

export async function findFreshGeoCandidates(
  pickupLat: number,
  pickupLng: number,
  nowMs = Date.now()
): Promise<CandidateRider[]> {
  const seen = new Map<string, number>();

  for (const radiusKm of SEARCH_RADII_KM) {
    const results = (await redis.geosearch(
      REDIS_KEYS.ridersGeo,
      'FROMLONLAT',
      pickupLng,
      pickupLat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      30,
      'WITHDIST'
    )) as Array<[string, string]>;

    for (const entry of results) {
      const riderId = String(entry[0]);
      const distanceKm = Number(entry[1]);
      const distanceMeters = Number.isFinite(distanceKm) ? distanceKm * 1000 : 0;
      if (!seen.has(riderId)) {
        seen.set(riderId, distanceMeters);
      }
    }
  }

  const orderedIds = Array.from(seen.keys());
  if (orderedIds.length === 0) {
    return [];
  }

  // Freshness filter immediately after GEOSEARCH closes the 5s sweeper gap.
  const cutoffMs = nowMs - env.RIDER_OFFLINE_SEC * 1000;
  const scores = await redis.zmscore(REDIS_KEYS.ridersLastSeen, ...orderedIds);

  const fresh: CandidateRider[] = [];
  for (let i = 0; i < orderedIds.length; i++) {
    const rawScore = scores[i];
    if (rawScore !== null && Number(rawScore) >= cutoffMs) {
      const riderId = orderedIds[i];
      fresh.push({ riderId, distanceMeters: seen.get(riderId) ?? 0 });
    }
  }

  fresh.sort((a, b) => a.distanceMeters - b.distanceMeters);
  return fresh;
}

export async function dispatchOrder(
  orderId: string,
  attempt = 0
): Promise<{ matched: boolean; offerId?: string; riderId?: string; isBatched?: boolean }> {
  // Fast pre-check + stale offer expiration (lock order: orders -> dispatch_offers).
  const preCheck = await withTransaction(async (client) => {
    const orderRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
      return { skip: true as const, order: null, expiredCount: 0 };
    }

    const offerRes = await client.query<{
      id: string;
      rider_id: string;
      is_expired: boolean;
    }>(
      `SELECT id, rider_id, (expires_at <= NOW()) AS is_expired
       FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING'
       ORDER BY id ASC
       FOR UPDATE`,
      [orderId]
    );

    let expiredCount = 0;
    for (const offer of offerRes.rows) {
      if (!offer.is_expired) {
        return { skip: true as const, order: null, expiredCount };
      }

      const expired = await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE id = $1 AND status = 'PENDING' AND expires_at <= NOW()
         RETURNING id`,
        [offer.id]
      );
      if (expired.rows.length > 0) {
        expiredCount += 1;
        await client.query(
          `UPDATE orders
           SET offer_timeout_count = offer_timeout_count + 1, updated_at = NOW()
           WHERE id = $1`,
          [orderId]
        );
        await client.query(
          `INSERT INTO order_events (order_id, event_type, actor_role, from_status, to_status, metadata)
           VALUES ($1, 'OFFER_EXPIRED', 'system', 'READY', 'READY', $2::jsonb)`,
          [orderId, JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id })]
        );
      }
    }

    return { skip: false as const, order, expiredCount };
  });

  if (preCheck.expiredCount > 0) {
    incrementMetric('offers_expired', preCheck.expiredCount);
  }

  if (preCheck.skip || !preCheck.order) {
    return { matched: false };
  }

  const orderSnapshot = preCheck.order;
  const pickupLat = Number(orderSnapshot.pickup_lat);
  const pickupLng = Number(orderSnapshot.pickup_lng);
  const dropoffLat = Number(orderSnapshot.dropoff_lat);
  const dropoffLng = Number(orderSnapshot.dropoff_lng);

  // Exclude explicitly REJECTED riders, and EXPIRED riders on initial pass (attempt === 0).
  const excludedStatuses = attempt === 0 ? ['REJECTED', 'EXPIRED'] : ['REJECTED'];
  const excludedRes = await pool.query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id
     FROM dispatch_offers
     WHERE order_id = $1 AND status = ANY($2::text[])`,
    [orderId, excludedStatuses]
  );
  const excludedSet = new Set(excludedRes.rows.map((row) => row.rider_id));

  const geoCandidates = await findFreshGeoCandidates(pickupLat, pickupLng);
  const eligibleCandidates = geoCandidates.filter((c) => !excludedSet.has(c.riderId));

  let matchedOffer: {
    offerId: string;
    riderId: string;
    isBatched: boolean;
    detourMeters: number | null;
    distanceMeters: number;
  } | null = null;

  if (eligibleCandidates.length > 0) {
    const distanceByRider = new Map(
      eligibleCandidates.map((c) => [c.riderId, c.distanceMeters])
    );
    const candidateIds = eligibleCandidates.map((c) => c.riderId);
    const surge = await computeSurgeMultiplier(pickupLat, pickupLng);

    try {
      matchedOffer = await withTransaction(async (client) => {
        // Global lock order step 1: orders.
        const orderLock = await client.query<OrderRow>(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [orderId]
        );
        const order = orderLock.rows[0];
        if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
          return null;
        }

        // Global lock order step 2: candidate riders locked in id ASC order with SKIP LOCKED.
        const riderRows = await client.query<LockedRiderRow>(
          `SELECT id, capacity, active_orders, status, last_lat, last_lng
           FROM riders
           WHERE id = ANY($1::uuid[])
             AND status = 'ONLINE'
           ORDER BY id ASC
           FOR UPDATE SKIP LOCKED`,
          [candidateIds]
        );
        if (riderRows.rows.length === 0) {
          return null;
        }

        // Global lock order step 3: dispatch_offers.
        const liveOfferCheck = await client.query<{ id: string }>(
          `SELECT id
           FROM dispatch_offers
           WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
           ORDER BY id ASC
           FOR UPDATE`,
          [orderId]
        );
        if (liveOfferCheck.rows.length > 0) {
          return null;
        }

        const lockedIds = riderRows.rows.map((r) => r.id);

        // Count live PENDING offers for each candidate while holding the rider row lock.
        const pendingCountsRes = await client.query<{ rider_id: string; pending_count: number }>(
          `SELECT rider_id, COUNT(*)::int AS pending_count
           FROM dispatch_offers
           WHERE rider_id = ANY($1::uuid[])
             AND status = 'PENDING'
             AND expires_at > NOW()
           GROUP BY rider_id`,
          [lockedIds]
        );
        const pendingByRider = new Map(
          pendingCountsRes.rows.map((row) => [row.rider_id, Number(row.pending_count)])
        );

        // Order locked riders back by closest GEOSEARCH distance.
        const sortedRiders = riderRows.rows.slice().sort((a, b) => {
          return (distanceByRider.get(a.id) ?? 0) - (distanceByRider.get(b.id) ?? 0);
        });

        let selected: {
          rider: LockedRiderRow;
          pass: 1 | 2 | 3;
          isBatched: boolean;
          detourMeters: number | null;
        } | null = null;

        // Pass 1: idle riders (active_orders === 0 && pending === 0).
        for (const rider of sortedRiders) {
          const pending = pendingByRider.get(rider.id) ?? 0;
          if (rider.active_orders === 0 && pending === 0) {
            selected = { rider, pass: 1, isBatched: false, detourMeters: null };
            break;
          }
        }

        // Pass 2: batching eligible (active_orders === 1 && capacity >= 2 && pending === 0 && detour <= max).
        if (!selected) {
          for (const rider of sortedRiders) {
            const pending = pendingByRider.get(rider.id) ?? 0;
            if (rider.active_orders === 1 && rider.capacity >= 2 && pending === 0) {
              const activeOrderRes = await client.query<{
                status: 'READY' | 'PICKED_UP';
                pickup_lat: number;
                pickup_lng: number;
                dropoff_lat: number;
                dropoff_lng: number;
              }>(
                `SELECT status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
                 FROM orders
                 WHERE assigned_rider_id = $1
                   AND status IN ('READY', 'PICKED_UP')
                 ORDER BY ready_at ASC NULLS LAST
                 LIMIT 1`,
                [rider.id]
              );
              const existingOrder = activeOrderRes.rows[0];
              if (!existingOrder) {
                continue;
              }

              const [metaLat, metaLng] = await redis.hmget(riderMetaKey(rider.id), 'lat', 'lng');
              const riderLat = metaLat !== null ? Number(metaLat) : rider.last_lat;
              const riderLng = metaLng !== null ? Number(metaLng) : rider.last_lng;
              if (riderLat === null || riderLng === null || !Number.isFinite(riderLat) || !Number.isFinite(riderLng)) {
                continue;
              }

              const evalResult = evaluateBatchDetour({
                riderLocation: { lat: riderLat, lng: riderLng },
                existingOrder: {
                  status: existingOrder.status,
                  pickup: {
                    lat: Number(existingOrder.pickup_lat),
                    lng: Number(existingOrder.pickup_lng),
                  },
                  dropoff: {
                    lat: Number(existingOrder.dropoff_lat),
                    lng: Number(existingOrder.dropoff_lng),
                  },
                },
                newOrder: {
                  pickup: { lat: pickupLat, lng: pickupLng },
                  dropoff: { lat: dropoffLat, lng: dropoffLng },
                },
              });

              if (evalResult.eligible) {
                selected = {
                  rider,
                  pass: 2,
                  isBatched: true,
                  detourMeters: evalResult.detourMeters,
                };
                break;
              }
            }
          }
        }

        // Pass 3: partial capacity (active_orders + pending < capacity && capacity >= 2).
        if (!selected) {
          for (const rider of sortedRiders) {
            const pending = pendingByRider.get(rider.id) ?? 0;
            if (rider.capacity >= 2 && rider.active_orders + pending < rider.capacity) {
              selected = {
                rider,
                pass: 3,
                isBatched: rider.active_orders >= 1,
                detourMeters: null,
              };
              break;
            }
          }
        }

        if (!selected) {
          return null;
        }

        const distanceMeters = distanceByRider.get(selected.rider.id) ?? 0;
        const insertOfferRes = await client.query<{ id: string }>(
          `INSERT INTO dispatch_offers (
             order_id,
             rider_id,
             status,
             distance_meters,
             is_batched,
             detour_meters,
             expires_at
           )
           VALUES ($1, $2, 'PENDING', $3, $4, $5, NOW() + make_interval(secs => $6))
           RETURNING id`,
          [
            orderId,
            selected.rider.id,
            distanceMeters,
            selected.isBatched,
            selected.detourMeters,
            env.OFFER_TTL_SEC,
          ]
        );
        const offerId = insertOfferRes.rows[0].id;

        if (Number(order.surge_multiplier) !== surge.multiplier) {
          await client.query(
            `UPDATE orders
             SET surge_multiplier = $2, updated_at = NOW()
             WHERE id = $1`,
            [orderId, surge.multiplier.toFixed(2)]
          );
        }

        await client.query(
          `INSERT INTO order_events (order_id, event_type, actor_role, from_status, to_status, metadata)
           VALUES ($1, 'OFFER_CREATED', 'system', 'READY', 'READY', $2::jsonb)`,
          [
            orderId,
            JSON.stringify({
              offer_id: offerId,
              rider_id: selected.rider.id,
              distance_meters: Math.round(distanceMeters),
              is_batched: selected.isBatched,
              detour_meters:
                selected.detourMeters !== null ? Math.round(selected.detourMeters) : null,
              pass: selected.pass,
            }),
          ]
        );

        return {
          offerId,
          riderId: selected.rider.id,
          isBatched: selected.isBatched,
          detourMeters: selected.detourMeters,
          distanceMeters,
        };
      });
    } catch (err) {
      const pgErr = err as PgError;
      if (pgErr && pgErr.code === '23505') {
        // Another worker created a PENDING offer concurrently; safe no-op.
        return { matched: false };
      }
      throw err;
    }
  }

  if (matchedOffer) {
    incrementMetric('offers_created');
    if (matchedOffer.isBatched) {
      incrementMetric('batches_created');
    }
    await enqueueOfferTimeout(matchedOffer.offerId, env.OFFER_TTL_SEC * 1000);
    await publishOrderEvent(orderId, {
      type: 'OFFER_CREATED',
      order_id: orderId,
      offer_id: matchedOffer.offerId,
      rider_id: matchedOffer.riderId,
      is_batched: matchedOffer.isBatched,
      timestamp: new Date().toISOString(),
    });
    return {
      matched: true,
      offerId: matchedOffer.offerId,
      riderId: matchedOffer.riderId,
      isBatched: matchedOffer.isBatched,
    };
  }

  // No rider matched; bound retries by MAX_DISPATCH_RETRIES and order READY age (15 min).
  const readyAtMs = orderSnapshot.ready_at ? new Date(orderSnapshot.ready_at).getTime() : Date.now();
  const readyAgeMs = Date.now() - readyAtMs;
  if (attempt >= MAX_DISPATCH_RETRIES || readyAgeMs > MAX_DISPATCH_RETRY_AGE_MS) {
    logger.warn(
      { orderId, attempt, readyAgeMs },
      'Stopping dispatch retries: max attempts or max READY age exceeded'
    );
    return { matched: false };
  }

  const delayMs = Math.min(20000, 3000 * Math.pow(2, attempt));
  const nextAttempt = attempt + 1;
  await enqueueDispatchOrder(orderId, {
    attempt: nextAttempt,
    delayMs,
    jobId: `dispatch-retry-${orderId}-${nextAttempt}`,
  });
  return { matched: false };
}

export async function expireOffer(
  offerId: string
): Promise<{ expired: boolean; orderId: string | null }> {
  const lookup = await pool.query<{ id: string; order_id: string }>(
    'SELECT id, order_id FROM dispatch_offers WHERE id = $1',
    [offerId]
  );
  const found = lookup.rows[0];
  if (!found) {
    return { expired: false, orderId: null };
  }

  const txResult = await withTransaction(async (client) => {
    // Global lock order: orders -> dispatch_offers.
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [found.order_id]);
    await client.query('SELECT id FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);

    const updateRes = await client.query<{ id: string; order_id: string; rider_id: string }>(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1
         AND status = 'PENDING'
         AND expires_at <= NOW()
       RETURNING id, order_id, rider_id`,
      [offerId]
    );

    const row = updateRes.rows[0];
    if (!row) {
      return { expired: false, orderId: null as string | null };
    }

    await client.query(
      `UPDATE orders
       SET offer_timeout_count = offer_timeout_count + 1, updated_at = NOW()
       WHERE id = $1`,
      [row.order_id]
    );
    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_role, from_status, to_status, metadata)
       VALUES ($1, 'OFFER_EXPIRED', 'system', 'READY', 'READY', $2::jsonb)`,
      [row.order_id, JSON.stringify({ offer_id: row.id, rider_id: row.rider_id })]
    );

    return { expired: true, orderId: row.order_id };
  });

  if (txResult.expired && txResult.orderId) {
    incrementMetric('offers_expired');
    // attempt=0 excludes the newly expired rider on the immediate next dispatch pass.
    await enqueueDispatchOrder(txResult.orderId, { attempt: 0 });
  }

  return txResult;
}

export async function listPendingOffersForRider(
  riderId: string
): Promise<{ offers: PendingOfferSummary[] }> {
  const result = await pool.query<PendingOfferSummary>(
    `SELECT id AS offer_id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId]
  );
  return { offers: result.rows };
}

export async function acceptOffer(riderId: string, offerId: string): Promise<OrderDto> {
  // Unlocked read first for 404/403 before acquiring transaction locks.
  const lookup = await pool.query<{ id: string; order_id: string; rider_id: string }>(
    'SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = $1',
    [offerId]
  );
  const found = lookup.rows[0];
  if (!found) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
  }
  if (found.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
  }

  const txResult = await withTransaction(async (client) => {
    // Global lock order: orders -> riders -> dispatch_offers.
    const orderRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [found.order_id]
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const riderRes = await client.query<{
      id: string;
      user_id: string;
      capacity: number;
      active_orders: number;
    }>('SELECT id, user_id, capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE', [
      riderId,
    ]);
    const rider = riderRes.rows[0];
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }

    const offerRes = await client.query<{
      id: string;
      status: string;
      is_expired: boolean;
    }>(
      `SELECT id, status, (expires_at <= NOW()) AS is_expired
       FROM dispatch_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    const offer = offerRes.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
    }
    if (offer.is_expired) {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }

    if (order.assigned_rider_id !== null) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is already assigned to a rider');
    }
    if (order.status !== 'READY') {
      throw new AppError(
        409,
        'ILLEGAL_STATE_TRANSITION',
        `Order in status ${order.status} cannot be accepted for delivery`
      );
    }

    // Atomic conditional UPDATEs — any 0-row update rolls back with 409.
    const offerUpdate = await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING' AND expires_at > NOW()
       RETURNING id`,
      [offerId]
    );
    if (offerUpdate.rows.length === 0) {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer is no longer pending or has expired');
    }

    const riderUpdate = await client.query<{ active_orders: number }>(
      `UPDATE riders
       SET active_orders = active_orders + 1
       WHERE id = $1 AND active_orders < capacity
       RETURNING active_orders`,
      [riderId]
    );
    if (riderUpdate.rows.length === 0) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is already at maximum order capacity');
    }

    const orderUpdate = await client.query<OrderRow>(
      `UPDATE orders
       SET assigned_rider_id = $1, updated_at = NOW()
       WHERE id = $2 AND status = 'READY' AND assigned_rider_id IS NULL
       RETURNING *`,
      [riderId, found.order_id]
    );
    if (orderUpdate.rows.length === 0) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment');
    }

    const updatedOrder = orderUpdate.rows[0];
    const activeOrders = Number(riderUpdate.rows[0].active_orders);

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, from_status, to_status, metadata)
       VALUES ($1, 'RIDER_ASSIGNED', $2, 'rider', 'READY', 'READY', $3::jsonb)`,
      [updatedOrder.id, rider.user_id, JSON.stringify({ offer_id: offerId, rider_id: riderId })]
    );

    return { order: mapOrder(updatedOrder), activeOrders };
  });

  incrementMetric('offers_accepted');
  await redis.sadd(riderOrdersKey(riderId), txResult.order.id);
  await redis.hset(riderMetaKey(riderId), 'active_orders', String(txResult.activeOrders));
  await publishOrderEvent(txResult.order.id, {
    type: 'RIDER_ASSIGNED',
    order_id: txResult.order.id,
    rider_id: riderId,
    status: txResult.order.status,
    timestamp: new Date().toISOString(),
  });

  return txResult.order;
}

export async function rejectOffer(
  riderId: string,
  offerId: string
): Promise<{ ok: true; offer_id: string; order_id: string; status: 'REJECTED' }> {
  const lookup = await pool.query<{ id: string; order_id: string; rider_id: string }>(
    'SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = $1',
    [offerId]
  );
  const found = lookup.rows[0];
  if (!found) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
  }
  if (found.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
  }

  await withTransaction(async (client) => {
    // Global lock order: orders -> dispatch_offers.
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [found.order_id]);
    const offerRes = await client.query<{ status: string; is_expired: boolean }>(
      `SELECT status, (expires_at <= NOW()) AS is_expired
       FROM dispatch_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    const offer = offerRes.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
    }
    if (offer.is_expired) {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'REJECTED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING'`,
      [offerId]
    );

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_role, from_status, to_status, metadata)
       VALUES ($1, 'OFFER_REJECTED', 'rider', 'READY', 'READY', $2::jsonb)`,
      [found.order_id, JSON.stringify({ offer_id: offerId, rider_id: riderId })]
    );
  });

  incrementMetric('offers_rejected');
  await enqueueDispatchOrder(found.order_id, { attempt: 0 });
  return {
    ok: true,
    offer_id: offerId,
    order_id: found.order_id,
    status: 'REJECTED',
  };
}

export async function triggerWaitingOrdersDispatch(limit = 20): Promise<number> {
  const result = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.assigned_rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM dispatch_offers d
         WHERE d.order_id = o.id
           AND d.status = 'PENDING'
           AND d.expires_at > NOW()
       )
     ORDER BY o.ready_at ASC NULLS LAST
     LIMIT $1`,
    [limit]
  );

  const nowMs = Date.now();
  for (let i = 0; i < result.rows.length; i++) {
    const orderId = result.rows[i].id;
    await enqueueDispatchOrder(orderId, {
      attempt: 0,
      jobId: `dispatch-wake-${orderId}-${nowMs}-${i}`,
    });
  }

  return result.rows.length;
}

export async function rebuildRiderOrdersCache(): Promise<number> {
  const result = await pool.query<{ id: string; assigned_rider_id: string }>(
    `SELECT id, assigned_rider_id
     FROM orders
     WHERE assigned_rider_id IS NOT NULL
       AND status IN ('READY', 'PICKED_UP')`
  );

  const grouped = new Map<string, string[]>();
  for (const row of result.rows) {
    const list = grouped.get(row.assigned_rider_id) ?? [];
    list.push(row.id);
    grouped.set(row.assigned_rider_id, list);
  }

  // Clear existing rider:orders:* keys first so stale memberships never survive restart.
  let cursor = '0';
  const staleKeys: string[] = [];
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', 'rider:orders:*', 'COUNT', 200);
    cursor = nextCursor;
    staleKeys.push(...keys);
  } while (cursor !== '0');

  const pipeline = redis.pipeline();
  if (staleKeys.length > 0) {
    pipeline.del(...staleKeys);
  }
  for (const [riderId, orderIds] of grouped.entries()) {
    pipeline.sadd(riderOrdersKey(riderId), ...orderIds);
  }
  await pipeline.exec();

  logger.info(
    { riderCount: grouped.size, activeOrdersCount: result.rows.length },
    'Rebuilt rider:orders Redis cache from Postgres'
  );
  return result.rows.length;
}
