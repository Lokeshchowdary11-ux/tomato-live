import type { Request, Response, NextFunction } from 'express';
import {
  ensureRedisConnected,
  getRedis,
  isRedisQuotaError,
  markRedisQuotaExceeded,
  REDIS_KEYS,
} from '../lib/redis.ts';
import { AppError } from '../lib/errors.ts';
import { env } from '../config/env.ts';

interface RateLimitOptions {
  bucket: string;
  windowSeconds: number;
  maxRequests: number;
  bypassWhenEvalEnabled?: boolean;
  keyFn?: (req: Request) => string;
}

export function createRateLimiter(options: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (options.bypassWhenEvalEnabled && env.ENABLE_EVAL_HOOKS && req.headers['x-eval-run'] === '1') {
      next();
      return;
    }

    const redis = getRedis();
    const ready = await ensureRedisConnected(redis);
    if (!ready) {
      // Do not fail normal requests if Redis is transiently unreachable
      next();
      return;
    }

    try {
      const identifier = options.keyFn
        ? options.keyFn(req)
        : (req.ip || req.socket.remoteAddress || 'unknown');
      const windowBucket = Math.floor(Date.now() / (options.windowSeconds * 1000));
      const key = `${REDIS_KEYS.rateLimit(options.bucket, identifier)}:${windowBucket}`;

      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, options.windowSeconds + 1);
      }

      res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - count)));

      if (count > options.maxRequests) {
        next(
          new AppError(
            429,
            'RATE_LIMITED',
            `Rate limit exceeded for ${options.bucket}. Retry shortly.`
          )
        );
        return;
      }
      next();
    } catch (err) {
      if (isRedisQuotaError(err)) {
        markRedisQuotaExceeded('rate_limit', err instanceof Error ? err.message : String(err));
      }
      next();
    }
  };
}
