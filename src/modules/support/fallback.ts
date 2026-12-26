import type { SupportEvidence, SupportToolName } from './tools';

export function buildDeterministicAnswer(
  question: string,
  evidence: SupportEvidence
): { answer: string; tools_called: SupportToolName[] } {
  const { order, rider_eta: riderEta, delay, events } = evidence;

  const etaPart =
    order.status === 'DELIVERED' || order.status === 'CANCELLED'
      ? 'Estimated remaining time is 0 seconds.'
      : `Current estimated time to delivery is approximately ${riderEta.eta_seconds} seconds (${Math.ceil(riderEta.eta_seconds / 60)} min).`;

  const riderPart = order.assigned_rider_id
    ? `Assigned rider ID: ${order.assigned_rider_id} (status: ${riderEta.rider_status ?? 'UNKNOWN'}).`
    : 'No rider is currently assigned.';

  const lastEvent = events[events.length - 1];
  const eventPart = lastEvent
    ? `Most recent event: ${lastEvent.event_type} at ${lastEvent.created_at}.`
    : 'No order events recorded yet.';

  const isWhyLate = /late|delay|slow|why|taking so long/i.test(question);

  const answer = isWhyLate
    ? `Order ${order.id} has status ${order.status} with delay reason ${delay.delay_reason}. ${delay.explanation} ${riderPart} ${etaPart} ${eventPart}`
    : `Order ${order.id} is currently ${order.status} (payment: ${order.payment_status}, delay reason: ${delay.delay_reason}). ${delay.explanation} ${riderPart} ${etaPart} ${eventPart}`;

  return {
    answer,
    tools_called: [
      'get_order',
      'get_dispatch_events',
      'get_rider_location_eta',
      'classify_delay_reason',
    ],
  };
}
