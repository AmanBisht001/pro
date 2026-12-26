import { Router, type Request, type Response } from 'express';
import { validateBody } from '../../middleware/validate';
import { loginSchema, registerSchema, type LoginInput, type RegisterInput } from './schemas';
import { loginUser, registerUser } from './service';

export const authRouter = Router();

authRouter.post(
  '/register',
  validateBody(registerSchema),
  async (req: Request, res: Response) => {
    const result = await registerUser(req.body as RegisterInput);
    res.status(201).json(result);
  }
);

authRouter.post(
  '/login',
  validateBody(loginSchema),
  async (req: Request, res: Response) => {
    const result = await loginUser(req.body as LoginInput);
    res.status(200).json(result);
  }
);
