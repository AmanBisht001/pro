import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { rateLimit } from '../../middleware/rateLimit';
import { validateBody, validateParams } from '../../middleware/validate';
import { riderIdParamsSchema, updateLocationSchema, type UpdateLocationInput } from './schemas';
import { updateRiderLocation } from './service';

export const locationsRouter = Router();

locationsRouter.post(
  '/:id/location',
  requireAuth,
  rateLimit('location'),
  validateParams(riderIdParamsSchema),
  validateBody(updateLocationSchema),
  async (req: Request, res: Response) => {
    const { id: riderId } = res.locals.validatedParams as { id: string };
    const user = req.user!;

    const isAllowed =
      user.role === 'admin' || (user.role === 'rider' && user.rider_id === riderId);
    if (!isAllowed) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update your own rider location');
    }

    const result = await updateRiderLocation(riderId, req.body as UpdateLocationInput);
    res.status(200).json(result);
  }
);
