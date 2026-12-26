import { pool } from '../../db/pool';
import { redis } from '../../redis/client';
import { riderMetaKey } from '../../redis/keys';
import { mapOrder, type OrderDto, type OrderRow } from '../orders/mapper';
import { computeOrderEtaSeconds, haversineMeters, travelSeconds, type LatLng } from '../tracking/eta';

export type DelayReason =
  | 'CANCELLED'
  | 'PAYMENT_PENDING'
  | 'RIDER_OFFER_TIMEOUT'
  | 'NO_RIDER_AVAILABLE'
  | 'RESTAURANT_PREP_DELAY'
  | 'TRANSIT_DELAY'
  | 'ON_TIME';

export interface DispatchEventSummary {
  id: string;
  event_type: string;
  actor_role: string | null;
  from_status: string | null;
  to_status: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface RiderLocationEtaSummary {
  assigned_rider_id: string | null;
  rider_status: string | null;
  rider_location: LatLng | null;
  eta_seconds: number;
  direct_transit_seconds: number;
}

export interface DelayClassification {
  delay_reason: DelayReason;
  explanation: string;
  elapsed_seconds: number;
}

export interface SupportEvidence {
  order: OrderDto;
  events: DispatchEventSummary[];
  rider_eta: RiderLocationEtaSummary;
  delay: DelayClassification;
}

export const SUPPORT_TOOL_NAMES = [
  'get_order',
  'get_dispatch_events',
  'get_rider_location_eta',
  'classify_delay_reason',
] as const;

export type SupportToolName = (typeof SUPPORT_TOOL_NAMES)[number];

export async function toolGetOrder(orderId: string): Promise<OrderDto | null> {
  const result = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const row = result.rows[0];
  return row ? mapOrder(row) : null;
}

export async function toolGetDispatchEvents(orderId: string): Promise<DispatchEventSummary[]> {
  const result = await pool.query<{
    id: string;
    event_type: string;
    actor_role: string | null;
    from_status: string | null;
    to_status: string | null;
    metadata: Record<string, unknown>;
    created_at: Date | string;
  }>(
    `SELECT id, event_type, actor_role, from_status, to_status, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC
     LIMIT 50`,
    [orderId]
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    event_type: row.event_type,
    actor_role: row.actor_role,
    from_status: row.from_status,
    to_status: row.to_status,
    metadata: row.metadata ?? {},
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  }));
}

export async function toolGetRiderLocationEta(order: OrderDto): Promise<RiderLocationEtaSummary> {
  let riderLocation: LatLng | null = null;
  let riderStatus: string | null = null;

  if (order.assigned_rider_id) {
    const [metaLat, metaLng, metaStatus] = await redis.hmget(
      riderMetaKey(order.assigned_rider_id),
      'lat',
      'lng',
      'status'
    );
    riderStatus = metaStatus;

    if (metaLat !== null && metaLng !== null) {
      const lat = Number(metaLat);
      const lng = Number(metaLng);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        riderLocation = { lat, lng };
      }
    } else {
      const riderRes = await pool.query<{
        status: string;
        last_lat: number | null;
        last_lng: number | null;
      }>('SELECT status, last_lat, last_lng FROM riders WHERE id = $1', [order.assigned_rider_id]);
      const rider = riderRes.rows[0];
      if (rider) {
        riderStatus = rider.status;
        if (rider.last_lat !== null && rider.last_lng !== null) {
          riderLocation = { lat: Number(rider.last_lat), lng: Number(rider.last_lng) };
        }
      }
    }
  }

  const pickup: LatLng = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff: LatLng = { lat: order.dropoff_lat, lng: order.dropoff_lng };

  const etaSeconds = computeOrderEtaSeconds({
    status: order.status,
    prepTimeSec: order.prep_time_sec,
    pickup,
    dropoff,
    riderLocation,
  });

  const directTransitSeconds = travelSeconds(haversineMeters(pickup, dropoff));

  return {
    assigned_rider_id: order.assigned_rider_id,
    rider_status: riderStatus,
    rider_location: riderLocation,
    eta_seconds: etaSeconds,
    direct_transit_seconds: directTransitSeconds,
  };
}

export function toolClassifyDelayReason(
  order: OrderDto,
  riderEta: RiderLocationEtaSummary,
  nowMs = Date.now()
): DelayClassification {
  const secondsSince = (iso: string | null): number => {
    if (!iso) return 0;
    const ms = new Date(iso).getTime();
    return Number.isFinite(ms) ? Math.max(0, Math.floor((nowMs - ms) / 1000)) : 0;
  };

  if (order.status === 'CANCELLED') {
    return {
      delay_reason: 'CANCELLED',
      explanation: order.cancel_reason
        ? `Order was cancelled: ${order.cancel_reason}.`
        : 'Order was cancelled.',
      elapsed_seconds: secondsSince(order.cancelled_at ?? order.updated_at),
    };
  }

  if (order.payment_status !== 'PAID') {
    return {
      delay_reason: 'PAYMENT_PENDING',
      explanation: `Payment status is ${order.payment_status}; awaiting payment confirmation.`,
      elapsed_seconds: secondsSince(order.placed_at),
    };
  }

  if (order.status === 'READY' && order.assigned_rider_id === null) {
    const waitingSec = secondsSince(order.ready_at);
    if (order.offer_timeout_count >= 1) {
      return {
        delay_reason: 'RIDER_OFFER_TIMEOUT',
        explanation: `Order is READY and unassigned after ${order.offer_timeout_count} timed-out rider offer(s).`,
        elapsed_seconds: waitingSec,
      };
    }
    if (waitingSec > 60) {
      return {
        delay_reason: 'NO_RIDER_AVAILABLE',
        explanation: `Order has been READY and unassigned for ${waitingSec} seconds with no available rider yet.`,
        elapsed_seconds: waitingSec,
      };
    }
  }

  if (order.status === 'ACCEPTED') {
    const prepElapsedSec = secondsSince(order.accepted_at ?? order.placed_at);
    if (prepElapsedSec > order.prep_time_sec) {
      return {
        delay_reason: 'RESTAURANT_PREP_DELAY',
        explanation: `Restaurant preparation has taken ${prepElapsedSec} seconds, exceeding the estimated ${order.prep_time_sec} seconds.`,
        elapsed_seconds: prepElapsedSec,
      };
    }
  }

  if (order.status === 'PICKED_UP') {
    const transitElapsedSec = secondsSince(order.picked_up_at);
    const thresholdSec = Math.max(900, Math.round(riderEta.direct_transit_seconds * 1.5));
    if (transitElapsedSec > thresholdSec) {
      return {
        delay_reason: 'TRANSIT_DELAY',
        explanation: `Transit has taken ${transitElapsedSec} seconds, exceeding the ${thresholdSec}-second threshold.`,
        elapsed_seconds: transitElapsedSec,
      };
    }
  }

  return {
    delay_reason: 'ON_TIME',
    explanation: `Order is currently ${order.status} and progressing within expected thresholds.`,
    elapsed_seconds: secondsSince(order.updated_at),
  };
}

export async function executeAllSupportTools(orderId: string): Promise<SupportEvidence | null> {
  const order = await toolGetOrder(orderId);
  if (!order) {
    return null;
  }

  const events = await toolGetDispatchEvents(orderId);
  const riderEta = await toolGetRiderLocationEta(order);
  const delay = toolClassifyDelayReason(order, riderEta);

  return {
    order,
    events,
    rider_eta: riderEta,
    delay,
  };
}
