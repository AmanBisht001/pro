import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool';
import { requireAuthAllowQuery } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { rateLimit } from '../../middleware/rateLimit';
import { validateParams } from '../../middleware/validate';
import { redis } from '../../redis/client';
import { riderMetaKey } from '../../redis/keys';
import { mapOrder, type OrderRow } from '../orders/mapper';
import { canReadOrder } from '../orders/stateMachine';
import { trackingBroker } from './broker';
import { computeOrderEtaSeconds, type LatLng } from './eta';

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const HEARTBEAT_INTERVAL_MS = 15000;

export const trackingRouter = Router();

trackingRouter.get(
  '/:id/track',
  requireAuthAllowQuery,
  rateLimit('orders'),
  validateParams(orderIdParamsSchema),
  async (req: Request, res: Response) => {
    const { id: orderId } = res.locals.validatedParams as { id: string };
    const user = req.user!;

    const orderResult = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    if (!canReadOrder(user, order)) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to track this order');
    }

    let riderLocation: LatLng | null = null;
    if (order.assigned_rider_id) {
      const [metaLat, metaLng] = await redis.hmget(
        riderMetaKey(order.assigned_rider_id),
        'lat',
        'lng'
      );
      if (metaLat !== null && metaLng !== null) {
        const lat = Number(metaLat);
        const lng = Number(metaLng);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          riderLocation = { lat, lng };
        }
      } else {
        const riderRow = await pool.query<{ last_lat: number | null; last_lng: number | null }>(
          'SELECT last_lat, last_lng FROM riders WHERE id = $1',
          [order.assigned_rider_id]
        );
        const r = riderRow.rows[0];
        if (r && r.last_lat !== null && r.last_lng !== null) {
          riderLocation = { lat: Number(r.last_lat), lng: Number(r.last_lng) };
        }
      }
    }

    const mapped = mapOrder(order);
    const etaSeconds = computeOrderEtaSeconds({
      status: mapped.status,
      prepTimeSec: mapped.prep_time_sec,
      pickup: { lat: mapped.pickup_lat, lng: mapped.pickup_lng },
      dropoff: { lat: mapped.dropoff_lat, lng: mapped.dropoff_lng },
      riderLocation,
    });

    await trackingBroker.start();

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const snapshot = {
      type: 'SNAPSHOT',
      order_id: mapped.id,
      status: mapped.status,
      payment_status: mapped.payment_status,
      assigned_rider_id: mapped.assigned_rider_id,
      rider_location: riderLocation,
      eta_seconds: etaSeconds,
      order: mapped,
      timestamp: new Date().toISOString(),
    };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

    const unsubscribe = trackingBroker.subscribe(orderId, res);

    const heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      res.write(': heartbeat\n\n');
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();

    let cleaned = false;
    function cleanup(): void {
      if (cleaned) {
        return;
      }
      cleaned = true;
      clearInterval(heartbeatTimer);
      unsubscribe();
    }

    req.on('close', cleanup);
    res.on('close', cleanup);
  }
);
