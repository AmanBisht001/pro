import { Router, type Request, type Response } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { rateLimit } from '../../middleware/rateLimit';
import { validateBody, validateParams } from '../../middleware/validate';
import {
  createOrderSchema,
  orderIdParamsSchema,
  updateOrderStatusSchema,
  type CreateOrderInput,
  type UpdateOrderStatusInput,
} from './schemas';
import { createOrder, getOrderById, updateOrderStatus } from './service';

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  requireAuth,
  rateLimit('orders'),
  requireRole('customer', 'admin'),
  validateBody(createOrderSchema),
  async (req: Request, res: Response) => {
    const rawKey = req.header('Idempotency-Key');
    const idempotencyKey = rawKey ? rawKey.trim() : '';
    if (!idempotencyKey) {
      throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    }

    const { order, replayed } = await createOrder(
      req.user!,
      idempotencyKey,
      req.body as CreateOrderInput
    );
    res.status(replayed ? 200 : 201).json(order);
  }
);

ordersRouter.get(
  '/:id',
  requireAuth,
  rateLimit('orders'),
  validateParams(orderIdParamsSchema),
  async (req: Request, res: Response) => {
    const { id } = res.locals.validatedParams as { id: string };
    const order = await getOrderById(req.user!, id);
    res.status(200).json(order);
  }
);

ordersRouter.post(
  '/:id/status',
  requireAuth,
  rateLimit('orders'),
  validateParams(orderIdParamsSchema),
  validateBody(updateOrderStatusSchema),
  async (req: Request, res: Response) => {
    const { id } = res.locals.validatedParams as { id: string };
    const order = await updateOrderStatus(
      req.user!,
      id,
      req.body as UpdateOrderStatusInput
    );
    res.status(200).json(order);
  }
);
