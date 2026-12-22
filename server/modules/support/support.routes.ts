import { Router } from 'express';
import { asyncHandler } from '../../lib/errors.ts';
import { authenticate, type AuthenticatedRequest } from '../../middleware/auth.ts';
import { createRateLimiter } from '../../middleware/rateLimit.ts';
import { supportAskSchema } from '../../../src/shared/validation.ts';
import { askSupportAgent } from './support.service.ts';

export const supportRouter = Router();

const supportLimiter = createRateLimiter({
  bucket: 'support_ask',
  windowSeconds: 60,
  maxRequests: 30,
  bypassWhenEvalEnabled: true,
  keyFn: (req) => (req as AuthenticatedRequest).user?.sub || req.ip || 'anon',
});

supportRouter.post(
  '/ask',
  authenticate,
  supportLimiter,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const parsed = supportAskSchema.parse(req.body);
    const result = await askSupportAgent({
      orderId: parsed.order_id,
      question: parsed.question,
      user: req.user!,
    });
    res.json(result);
  })
);
