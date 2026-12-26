import { logger } from '../config/logger';
import { redis } from './client';
import { REDIS_KEYS } from './keys';

export const METRIC_COUNTER_NAMES = [
  'offers_created',
  'offers_accepted',
  'offers_expired',
  'offers_rejected',
  'batches_created',
  'webhooks_rejected',
  'webhooks_deduped',
  'location_pings',
] as const;

export type MetricCounterName = (typeof METRIC_COUNTER_NAMES)[number];

export type MetricsCountersSnapshot = Record<MetricCounterName, number>;

/**
 * Fire-and-forget safe Redis HINCRBY on `metrics:counters`.
 * Never rejects or breaks a core request path if Redis metrics accounting fails.
 */
export function incrementMetric(field: MetricCounterName, by = 1): void {
  if (!Number.isInteger(by) || by === 0) {
    return;
  }

  void redis.hincrby(REDIS_KEYS.metricsCounters, field, by).catch((err) => {
    logger.warn({ err, field, by }, 'Failed to increment Redis metric counter');
  });
}

export async function getMetricsCounters(): Promise<MetricsCountersSnapshot> {
  const raw = await redis.hgetall(REDIS_KEYS.metricsCounters);

  const parseCounter = (field: MetricCounterName): number => {
    const val = raw[field];
    if (val === undefined) {
      return 0;
    }
    const num = Number.parseInt(val, 10);
    return Number.isSafeInteger(num) && num >= 0 ? num : 0;
  };

  return {
    offers_created: parseCounter('offers_created'),
    offers_accepted: parseCounter('offers_accepted'),
    offers_expired: parseCounter('offers_expired'),
    offers_rejected: parseCounter('offers_rejected'),
    batches_created: parseCounter('batches_created'),
    webhooks_rejected: parseCounter('webhooks_rejected'),
    webhooks_deduped: parseCounter('webhooks_deduped'),
    location_pings: parseCounter('location_pings'),
  };
}
