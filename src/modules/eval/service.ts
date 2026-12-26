import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { withTransaction } from '../../db/pool';
import { signAuthToken } from '../../middleware/auth';
import { redis } from '../../redis/client';
import { REDIS_KEYS, riderMetaKey } from '../../redis/keys';
import type { EvalActorsInput } from './schemas';

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

const METERS_PER_DEG_LAT = 111320;
const GOLDEN_ANGLE_RAD = 2.399963229728653;

function jitterCoordinate(
  baseLat: number,
  baseLng: number,
  index: number
): { lat: number; lng: number } {
  // Deterministic offset strictly < 200m (30m..180m).
  const radiusMeters = 30 + ((index % 6) * 30);
  const angle = index * GOLDEN_ANGLE_RAD;
  const dLat = (radiusMeters * Math.cos(angle)) / METERS_PER_DEG_LAT;
  const cosLat = Math.max(0.1, Math.cos((baseLat * Math.PI) / 180));
  const dLng = (radiusMeters * Math.sin(angle)) / (METERS_PER_DEG_LAT * cosLat);

  const lat = Math.max(-90, Math.min(90, baseLat + dLat));
  const lng = Math.max(-180, Math.min(180, baseLng + dLng));
  return { lat, lng };
}

export async function seedEvalActors(input: EvalActorsInput): Promise<EvalActorsResponse> {
  const passwordHash = await bcrypt.hash(`eval-${crypto.randomUUID()}`, 4);

  const seededRiders: Array<{
    id: string;
    token: string;
    capacity: number;
    lat: number;
    lng: number;
  }> = [];
  const seededRestaurants: Array<{ id: string; token: string }> = [];
  const seededCustomers: Array<{ id: string; token: string }> = [];

  await withTransaction(async (client) => {
    for (let i = 0; i < input.restaurants; i++) {
      const uuid = crypto.randomUUID();
      const email = `eval-restaurant-${uuid}@tomato.local`;
      const name = `Eval Restaurant ${i + 1}`;
      const coords = jitterCoordinate(input.near.lat, input.near.lng, i);

      const userRes = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ($1, $2, 'restaurant', $3)
         RETURNING id`,
        [email, passwordHash, name]
      );
      const userId = userRes.rows[0].id;

      const restRes = await client.query<{ id: string }>(
        `INSERT INTO restaurants (owner_user_id, name, lat, lng)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [userId, name, coords.lat, coords.lng]
      );
      const restaurantId = restRes.rows[0].id;

      seededRestaurants.push({
        id: restaurantId,
        token: signAuthToken({
          sub: userId,
          role: 'restaurant',
          rider_id: null,
          restaurant_id: restaurantId,
        }),
      });
    }

    for (let i = 0; i < input.riders; i++) {
      const uuid = crypto.randomUUID();
      const email = `eval-rider-${uuid}@tomato.local`;
      const name = `Eval Rider ${i + 1}`;
      const coords = jitterCoordinate(input.near.lat, input.near.lng, i + input.restaurants);

      const userRes = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ($1, $2, 'rider', $3)
         RETURNING id`,
        [email, passwordHash, name]
      );
      const userId = userRes.rows[0].id;

      const riderRes = await client.query<{ id: string; capacity: number }>(
        `INSERT INTO riders (user_id, capacity, active_orders, status, last_lat, last_lng, last_seen_at)
         VALUES ($1, $2, 0, 'ONLINE', $3, $4, NOW())
         RETURNING id, capacity`,
        [userId, input.rider_capacity, coords.lat, coords.lng]
      );
      const riderId = riderRes.rows[0].id;
      const capacity = riderRes.rows[0].capacity;

      seededRiders.push({
        id: riderId,
        capacity,
        lat: coords.lat,
        lng: coords.lng,
        token: signAuthToken({
          sub: userId,
          role: 'rider',
          rider_id: riderId,
          restaurant_id: null,
        }),
      });
    }

    for (let i = 0; i < input.customers; i++) {
      const uuid = crypto.randomUUID();
      const email = `eval-customer-${uuid}@tomato.local`;
      const name = `Eval Customer ${i + 1}`;

      const userRes = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ($1, $2, 'customer', $3)
         RETURNING id`,
        [email, passwordHash, name]
      );
      const userId = userRes.rows[0].id;

      seededCustomers.push({
        id: userId,
        token: signAuthToken({
          sub: userId,
          role: 'customer',
          rider_id: null,
          restaurant_id: null,
        }),
      });
    }
  });

  if (seededRiders.length > 0) {
    const nowMs = Date.now();
    const pipeline = redis.pipeline();
    for (const rider of seededRiders) {
      // Redis GEO argument order: lng lat member.
      pipeline.geoadd(REDIS_KEYS.ridersGeo, rider.lng, rider.lat, rider.id);
      pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, rider.id);
      pipeline.hset(riderMetaKey(rider.id), {
        lat: String(rider.lat),
        lng: String(rider.lng),
        updated_at_ms: String(nowMs),
        status: 'ONLINE',
        capacity: String(rider.capacity),
        active_orders: '0',
        heading: '0',
        speed: '0',
      });
    }
    const pipelineResults = await pipeline.exec();
    if (pipelineResults) {
      for (const [err] of pipelineResults) {
        if (err) {
          throw err;
        }
      }
    }
  }

  return {
    riders: seededRiders.map(({ id, token, capacity }) => ({ id, token, capacity })),
    restaurants: seededRestaurants,
    customers: seededCustomers,
  };
}
