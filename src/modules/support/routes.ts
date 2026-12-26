import { Router, type Request, type Response } from 'express';
import { requireAuth, requireRole } from '../../middleware/auth';
import { rateLimit } from '../../middleware/rateLimit';
import { validateBody } from '../../middleware/validate';
import { askSupportSchema, type AskSupportInput } from './schemas';
import { askSupport } from './service';

export const supportRouter = Router();

supportRouter.post(
  '/ask',
  requireAuth,
  rateLimit('support'),
  requireRole('customer', 'admin'),
  validateBody(askSupportSchema),
  async (req: Request, res: Response) => {
    const result = await askSupport(req.user!, req.body as AskSupportInput);
    res.status(200).json(result);
  }
);
