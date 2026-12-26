export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  riderHistoryBuffer: 'rider:history:buffer',
  metricsCounters: 'metrics:counters',
  orderEventsPattern: 'order:*:events',
} as const;

export const QUEUE_NAMES = {
  dispatchOrder: 'dispatch-order',
  offerTimeout: 'offer-timeout',
} as const;

export function riderMetaKey(riderId: string): string {
  return `rider:meta:${riderId}`;
}

export function riderOrdersKey(riderId: string): string {
  return `rider:orders:${riderId}`;
}

export function riderHistoryLastKey(riderId: string): string {
  return `rider:history:last:${riderId}`;
}

export function rateLimitKey(bucket: string, actorId: string): string {
  return `rl:${bucket}:${actorId}`;
}

export function orderEventsChannel(orderId: string): string {
  return `order:${orderId}:events`;
}
