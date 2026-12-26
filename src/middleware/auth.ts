import type { NextFunction, Request, Response } from 'express';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { env } from '../config/env';
import { AppError } from './errorHandler';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  sub: string;
  role: UserRole;
  rider_id: string | null;
  restaurant_id: string | null;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const VALID_ROLES = new Set<UserRole>(['customer', 'restaurant', 'rider', 'admin']);

export function signAuthToken(claims: AuthUser): string {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(
    {
      sub: claims.sub,
      role: claims.role,
      rider_id: claims.rider_id,
      restaurant_id: claims.restaurant_id,
    },
    env.JWT_SECRET,
    options
  );
}

export function extractAuthToken(req: Request, allowQueryToken = false): string | null {
  const authHeader = req.header('Authorization');
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) {
      const token = match[1].trim();
      if (token.length > 0) {
        return token;
      }
    }
  }

  if (allowQueryToken && typeof req.query.token === 'string') {
    const token = req.query.token.trim();
    if (token.length > 0) {
      return token;
    }
  }

  return null;
}

function verifyAuthToken(token: string): AuthUser {
  let payload: unknown;
  try {
    payload = jwt.verify(token, env.JWT_SECRET);
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
  }

  if (!payload || typeof payload !== 'object') {
    throw new AppError(401, 'INVALID_TOKEN', 'Malformed authentication token payload');
  }

  const record = payload as Record<string, unknown>;
  const sub = typeof record.sub === 'string' && record.sub.length > 0 ? record.sub : null;
  const role =
    typeof record.role === 'string' && VALID_ROLES.has(record.role as UserRole)
      ? (record.role as UserRole)
      : null;

  if (!sub || !role) {
    throw new AppError(401, 'INVALID_TOKEN', 'Authentication token is missing required claims');
  }

  const riderId = typeof record.rider_id === 'string' ? record.rider_id : null;
  const restaurantId = typeof record.restaurant_id === 'string' ? record.restaurant_id : null;

  return {
    sub,
    role,
    rider_id: riderId,
    restaurant_id: restaurantId,
  };
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractAuthToken(req, false);
  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authentication token'));
    return;
  }

  try {
    req.user = verifyAuthToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAuthAllowQuery(req: Request, _res: Response, next: NextFunction): void {
  const token = extractAuthToken(req, true);
  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing authentication token'));
    return;
  }

  try {
    req.user = verifyAuthToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action'));
      return;
    }

    next();
  };
}
