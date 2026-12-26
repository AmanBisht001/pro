import { env } from '../../config/env';
import type { OrderStatus } from '../orders/mapper';

export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_METERS = 6371000;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_METERS * c;
}

export function travelSeconds(distanceMeters: number, speedKmh = env.URBAN_SPEED_KMH): number {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
    return 0;
  }
  const speedMps = (speedKmh * 1000) / 3600;
  if (!Number.isFinite(speedMps) || speedMps <= 0) {
    return 0;
  }
  return Math.max(0, Math.round(distanceMeters / speedMps));
}

export function computeOrderEtaSeconds(params: {
  status: OrderStatus;
  prepTimeSec: number;
  pickup: LatLng;
  dropoff: LatLng;
  riderLocation: LatLng | null;
  speedKmh?: number;
}): number {
  const speedKmh = params.speedKmh ?? env.URBAN_SPEED_KMH;

  switch (params.status) {
    case 'DELIVERED':
    case 'CANCELLED':
      return 0;
    case 'PLACED':
    case 'ACCEPTED':
      return Math.max(
        0,
        Math.round(params.prepTimeSec + travelSeconds(haversineMeters(params.pickup, params.dropoff), speedKmh))
      );
    case 'PICKED_UP': {
      const origin = params.riderLocation ?? params.pickup;
      return travelSeconds(haversineMeters(origin, params.dropoff), speedKmh);
    }
    case 'READY': {
      const directMeters = haversineMeters(params.pickup, params.dropoff);
      if (!params.riderLocation) {
        return travelSeconds(directMeters, speedKmh);
      }
      const toPickupMeters = haversineMeters(params.riderLocation, params.pickup);
      return travelSeconds(toPickupMeters + directMeters, speedKmh);
    }
  }
}
