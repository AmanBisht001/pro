import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { rateLimit } from '../../middleware/rateLimit';
import { validateParams } from '../../middleware/validate';
import { acceptOffer, listPendingOffersForRider, rejectOffer } from './service';

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerActionParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

function assertOwningRiderOrAdmin(req: Request, riderId: string): void {
  const user = req.user!;
  const allowed = user.role === 'admin' || (user.role === 'rider' && user.rider_id === riderId);
  if (!allowed) {
    throw new AppError(403, 'FORBIDDEN', 'You can only manage your own dispatch offers');
  }
}

export const dispatchRouter = Router();

dispatchRouter.get(
  '/:id/offers',
  requireAuth,
  rateLimit('default_auth'),
  validateParams(riderIdParamsSchema),
  async (req: Request, res: Response) => {
    const { id: riderId } = res.locals.validatedParams as { id: string };
    assertOwningRiderOrAdmin(req, riderId);
    const result = await listPendingOffersForRider(riderId);
    res.status(200).json(result);
  }
);

dispatchRouter.post(
  '/:id/offers/:offerId/accept',
  requireAuth,
  rateLimit('default_auth'),
  validateParams(offerActionParamsSchema),
  async (req: Request, res: Response) => {
    const { id: riderId, offerId } = res.locals.validatedParams as {
      id: string;
      offerId: string;
    };
    assertOwningRiderOrAdmin(req, riderId);
    const order = await acceptOffer(riderId, offerId);
    res.status(200).json(order);
  }
);

dispatchRouter.post(
  '/:id/offers/:offerId/reject',
  requireAuth,
  rateLimit('default_auth'),
  validateParams(offerActionParamsSchema),
  async (req: Request, res: Response) => {
    const { id: riderId, offerId } = res.locals.validatedParams as {
      id: string;
      offerId: string;
    };
    assertOwningRiderOrAdmin(req, riderId);
    const result = await rejectOffer(riderId, offerId);
    res.status(200).json(result);
  }
);
