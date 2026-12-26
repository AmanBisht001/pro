import express, { type Express, type Request, type Response } from 'express';
import swaggerUi from 'swagger-ui-express';
import { pool } from './db/pool';
import { openApiSpec } from './docs/openapi';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { authRouter } from './modules/auth/routes';
import { dispatchRouter } from './modules/dispatch/routes';
import { evalRouter } from './modules/eval/routes';
import { locationsRouter } from './modules/locations/routes';
import { ordersRouter } from './modules/orders/routes';
import { paymentWebhookHandler } from './modules/payments/routes';
import { supportRouter } from './modules/support/routes';
import { trackingBroker } from './modules/tracking/broker';
import { trackingRouter } from './modules/tracking/routes';
import { redis } from './redis/client';
import { getMetricsCounters } from './redis/metrics';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');

  const jsonParser = express.json();

  // Mount raw Buffer parsing strictly on POST /api/payments/webhook before express.json().
  app.post('/api/payments/webhook', express.raw({ type: '*/*' }), paymentWebhookHandler);

  // Skip JSON parsing on the webhook route so rawBody is never pre-parsed.
  app.use((req, res, next) => {
    if (req.path === '/api/payments/webhook') {
      return next();
    }
    return jsonParser(req, res, next);
  });

  app.get('/health', async (_req: Request, res: Response) => {
    let postgresStatus: 'up' | 'down' = 'down';
    let redisStatus: 'up' | 'down' = 'down';

    try {
      await pool.query('SELECT 1');
      postgresStatus = 'up';
    } catch {
      postgresStatus = 'down';
    }

    try {
      const pong = await redis.ping();
      if (pong === 'PONG') {
        redisStatus = 'up';
      }
    } catch {
      redisStatus = 'down';
    }

    const healthy = postgresStatus === 'up' && redisStatus === 'up';
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      postgres: postgresStatus,
      redis: redisStatus,
    });
  });

  app.get('/api/metrics', async (_req: Request, res: Response) => {
    const counters = await getMetricsCounters();
    res.status(200).json({
      ...counters,
      sse_clients_active: trackingBroker.getActiveClientCount(),
    });
  });

  app.get('/docs/openapi.json', (_req: Request, res: Response) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', authRouter);
  app.use('/api/eval', evalRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/riders', locationsRouter);
  app.use('/api/riders', dispatchRouter);
  app.use('/api/support', supportRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
