import type { OrderItem } from './schemas';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string | number;
  items: OrderItem[] | unknown;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  prep_time_sec: number;
  surge_multiplier: string | number;
  idempotency_key: string;
  request_hash: string;
  offer_timeout_count: number;
  placed_at: Date | string;
  paid_at: Date | string | null;
  accepted_at: Date | string | null;
  ready_at: Date | string | null;
  picked_up_at: Date | string | null;
  delivered_at: Date | string | null;
  cancelled_at: Date | string | null;
  cancel_reason: string | null;
  updated_at: Date | string;
}

export interface OrderDto {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  prep_time_sec: number;
  surge_multiplier: number;
  offer_timeout_count: number;
  placed_at: string;
  paid_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  updated_at: string;
}

export function toSafeInteger(value: string | number): number {
  const num = typeof value === 'string' ? Number(value) : value;
  if (!Number.isSafeInteger(num)) {
    throw new Error(`BIGINT value ${String(value)} cannot be safely converted to a JS integer`);
  }
  return num;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoString(value: Date | string | null): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIsoString(value);
}

export function mapOrder(row: OrderRow): OrderDto {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: toSafeInteger(row.total),
    items: Array.isArray(row.items) ? (row.items as OrderItem[]) : [],
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    prep_time_sec: Number(row.prep_time_sec),
    surge_multiplier: Number(row.surge_multiplier),
    offer_timeout_count: Number(row.offer_timeout_count),
    placed_at: toIsoString(row.placed_at),
    paid_at: toNullableIsoString(row.paid_at),
    accepted_at: toNullableIsoString(row.accepted_at),
    ready_at: toNullableIsoString(row.ready_at),
    picked_up_at: toNullableIsoString(row.picked_up_at),
    delivered_at: toNullableIsoString(row.delivered_at),
    cancelled_at: toNullableIsoString(row.cancelled_at),
    cancel_reason: row.cancel_reason ?? null,
    updated_at: toIsoString(row.updated_at),
  };
}
