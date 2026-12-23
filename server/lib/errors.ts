import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { logger } from './logger.ts';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: unknown;
    message?: unknown;
    meta?: {
      code?: unknown;
      message?: unknown;
      driverAdapterError?: { cause?: { originalCode?: unknown } };
    };
  };
  const code = typeof e.code === 'string' ? e.code : '';
  const metaCode = typeof e.meta?.code === 'string' ? e.meta.code : '';
  const originalCode =
    typeof e.meta?.driverAdapterError?.cause?.originalCode === 'string'
      ? e.meta.driverAdapterError.cause.originalCode
      : '';
  if (code === 'P2002' || code === '23505' || metaCode === '23505' || originalCode === '23505') {
    return true;
  }
  const combinedMessage = [
    typeof e.message === 'string' ? e.message : '',
    typeof e.meta?.message === 'string' ? e.meta.message : '',
  ].join(' ');
  return /23505|duplicate key value violates unique constraint/i.test(combinedMessage);
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const reqId = (req as Request & { requestId?: string }).requestId;

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(422).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request payload failed schema validation',
        details: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    });
    return;
  }

  // Handle Prisma connection / known errors cleanly without leaking internal SQL
  const maybePrisma = err as { code?: string; name?: string; message?: string };
  if (isUniqueConstraintError(err)) {
    res.status(409).json({
      error: {
        code: 'CONFLICT',
        message: 'A record with this unique constraint already exists',
      },
    });
    return;
  }
  if (maybePrisma?.code === 'P2025') {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'The requested resource was not found',
      },
    });
    return;
  }
  if (maybePrisma?.code === 'P2021' || maybePrisma?.code === 'P2022') {
    logger.warn('database_schema_not_migrated', {
      requestId: reqId,
      path: req.path,
      prismaCode: maybePrisma.code,
    });
    res.status(503).json({
      error: {
        code: 'SCHEMA_NOT_MIGRATED',
        message: 'PostgreSQL tables are missing. Run prisma migrate deploy against DATABASE_URL.',
      },
    });
    return;
  }
  if (
    maybePrisma?.name === 'PrismaClientInitializationError' ||
    maybePrisma?.code === 'P1001' ||
    maybePrisma?.code === 'P1002' ||
    maybePrisma?.code === 'ECONNREFUSED' ||
    (typeof maybePrisma?.message === 'string' &&
      (maybePrisma.message.includes("Can't reach database server") ||
        maybePrisma.message.includes('Environment variable not found: DATABASE_URL')))
  ) {
    logger.warn('database_unavailable', { requestId: reqId, path: req.path });
    res.status(503).json({
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message:
          'PostgreSQL database is unavailable. Configure DATABASE_URL and run migrations (see docker-compose.yml).',
      },
    });
    return;
  }

  logger.error('unhandled_error', {
    requestId: reqId,
    path: req.path,
    method: req.method,
    errorName: maybePrisma?.name || 'Error',
    errorMessage: err instanceof Error ? err.message : String(err),
  });

  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected server error occurred',
    },
  });
}

export function asyncHandler<T extends Request = Request>(
  fn: (req: T, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req as T, res, next)).catch(next);
  };
}
