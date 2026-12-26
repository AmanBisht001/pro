import { env } from '../../config/env';
import { haversineMeters, type LatLng } from '../tracking/eta';

export interface BatchOrderInfo {
  status: 'READY' | 'PICKED_UP';
  pickup: LatLng;
  dropoff: LatLng;
}

export interface BatchStop {
  order: 1 | 2;
  kind: 'P' | 'D';
  point: LatLng;
}

export interface BatchEvaluation {
  eligible: boolean;
  detourMeters: number;
  detour1Meters: number;
  detour2Meters: number;
  routeOrder: string[];
}

function buildPermutations(existingOrder: BatchOrderInfo, newOrder: { pickup: LatLng; dropoff: LatLng }): BatchStop[][] {
  const p1: BatchStop = { order: 1, kind: 'P', point: existingOrder.pickup };
  const d1: BatchStop = { order: 1, kind: 'D', point: existingOrder.dropoff };
  const p2: BatchStop = { order: 2, kind: 'P', point: newOrder.pickup };
  const d2: BatchStop = { order: 2, kind: 'D', point: newOrder.dropoff };

  if (existingOrder.status === 'READY') {
    return [
      [p1, d1, p2, d2],
      [p1, p2, d1, d2],
      [p1, p2, d2, d1],
      [p2, p1, d1, d2],
      [p2, p1, d2, d1],
      [p2, d2, p1, d1],
    ];
  }

  // O1 is already PICKED_UP: only D1 remains for order 1.
  return [
    [d1, p2, d2],
    [p2, d1, d2],
    [p2, d2, d1],
  ];
}

export function evaluateBatchDetour(params: {
  riderLocation: LatLng;
  existingOrder: BatchOrderInfo;
  newOrder: { pickup: LatLng; dropoff: LatLng };
  maxDetourMeters?: number;
}): BatchEvaluation {
  const maxDetourMeters = params.maxDetourMeters ?? env.BATCH_MAX_DETOUR_METERS;
  const { riderLocation, existingOrder, newOrder } = params;

  const direct1 =
    existingOrder.status === 'READY'
      ? haversineMeters(riderLocation, existingOrder.pickup) +
        haversineMeters(existingOrder.pickup, existingOrder.dropoff)
      : haversineMeters(riderLocation, existingOrder.dropoff);

  const direct2 =
    haversineMeters(riderLocation, newOrder.pickup) +
    haversineMeters(newOrder.pickup, newOrder.dropoff);

  const permutations = buildPermutations(existingOrder, newOrder);

  let bestMaxDetour = Number.POSITIVE_INFINITY;
  let bestDetour1 = Number.POSITIVE_INFINITY;
  let bestDetour2 = Number.POSITIVE_INFINITY;
  let bestRoute: string[] = [];

  for (const sequence of permutations) {
    let cursor = riderLocation;
    let cumDist = 0;
    let d1Dist = 0;
    let d2Dist = 0;

    for (const stop of sequence) {
      cumDist += haversineMeters(cursor, stop.point);
      cursor = stop.point;
      if (stop.order === 1 && stop.kind === 'D') {
        d1Dist = cumDist;
      }
      if (stop.order === 2 && stop.kind === 'D') {
        d2Dist = cumDist;
      }
    }

    const detour1 = Math.max(0, d1Dist - direct1);
    const detour2 = Math.max(0, d2Dist - direct2);
    const maxDetour = Math.max(detour1, detour2);

    if (maxDetour < bestMaxDetour) {
      bestMaxDetour = maxDetour;
      bestDetour1 = detour1;
      bestDetour2 = detour2;
      bestRoute = sequence.map((s) => `${s.kind}${s.order}`);
    }
  }

  return {
    eligible: bestMaxDetour <= maxDetourMeters,
    detourMeters: bestMaxDetour,
    detour1Meters: bestDetour1,
    detour2Meters: bestDetour2,
    routeOrder: bestRoute,
  };
}
