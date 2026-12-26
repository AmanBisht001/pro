import type { NextFunction, Request, Response } from 'express';
import type { ZodTypeAny } from 'zod';
import { AppError } from './errorHandler';

function formatZodIssues(issues: Array<{ path: (string | number)[]; message: string; code: string }>) {
  return issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
    code: issue.code,
  }));
}

export function validateBody<T extends ZodTypeAny>(schema: T) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    // Express 5 leaves req.body undefined when no body was parsed.
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      next(
        new AppError(
          400,
          'VALIDATION_ERROR',
          'Request body validation failed',
          formatZodIssues(parsed.error.issues)
        )
      );
      return;
    }
    req.body = parsed.data;
    next();
  };
}

export function validateParams<T extends ZodTypeAny>(schema: T) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.params ?? {});
    if (!parsed.success) {
      next(
        new AppError(
          400,
          'VALIDATION_ERROR',
          'Request params validation failed',
          formatZodIssues(parsed.error.issues)
        )
      );
      return;
    }
    res.locals.validatedParams = parsed.data;
    next();
  };
}

export function validateQuery<T extends ZodTypeAny>(schema: T) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Treat req.query as read-only in Express 5; store parsed query in res.locals.
    const parsed = schema.safeParse(req.query ?? {});
    if (!parsed.success) {
      next(
        new AppError(
          400,
          'VALIDATION_ERROR',
          'Request query validation failed',
          formatZodIssues(parsed.error.issues)
        )
      );
      return;
    }
    res.locals.validatedQuery = parsed.data;
    next();
  };
}
