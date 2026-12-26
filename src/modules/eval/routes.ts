import { Router, type Request, type Response } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { validateBody } from '../../middleware/validate';
import { evalActorsSchema, type EvalActorsInput } from './schemas';
import { seedEvalActors } from './service';

export const evalRouter = Router();

evalRouter.post(
  '/actors',
  (req, _res, next) => {
    if (env.ENABLE_EVAL_HOOKS !== 'true') {
      next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
      return;
    }
    next();
  },
  validateBody(evalActorsSchema),
  async (req: Request, res: Response) => {
    const result = await seedEvalActors(req.body as EvalActorsInput);
    res.status(201).json(result);
  }
);
