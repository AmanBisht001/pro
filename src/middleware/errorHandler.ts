import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from '../config/logger';

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details: unknown;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = Math.trunc(statusCode);
    this.code = code;
    this.details = details ?? null;
  }
}

export function buildErrorEnvelope(code: string, message: string, details: unknown = null): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      details: details ?? null,
    },
  };
}

export function notFoundHandler(req: Request, res: Response): void {
  res
    .status(404)
    .json(buildErrorEnvelope('NOT_FOUND', `Route ${req.method} ${req.path} not found`));
}

interface BodyParserSyntaxError extends SyntaxError {
  status?: number;
  statusCode?: number;
  body?: unknown;
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json(buildErrorEnvelope(err.code, err.message, err.details));
    return;
  }

  if (err instanceof ZodError) {
    const issues = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    }));
    res
      .status(400)
      .json(buildErrorEnvelope('VALIDATION_ERROR', 'Request validation failed', issues));
    return;
  }

  if (err instanceof SyntaxError) {
    const syntaxErr = err as BodyParserSyntaxError;
    if (syntaxErr.status === 400 || syntaxErr.statusCode === 400 || 'body' in syntaxErr) {
      res.status(400).json(buildErrorEnvelope('INVALID_JSON', 'Malformed JSON request body'));
      return;
    }
  }

  logger.error(
    { err, method: req.method, path: req.path },
    'Unhandled request error'
  );
  res
    .status(500)
    .json(buildErrorEnvelope('INTERNAL_ERROR', 'An unexpected internal error occurred'));
}
