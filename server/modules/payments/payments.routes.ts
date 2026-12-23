import crypto from 'crypto';
import { Router, type Request } from 'express';
import { PaymentStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma.ts';
import { env } from '../../config/env.ts';
import { AppError, asyncHandler } from '../../lib/errors.ts';
import { paymentWebhookSchema } from '../../../src/shared/validation.ts';
import { publishTrackingEvent } from '../../lib/redis.ts';
import { metrics } from '../../lib/metrics.ts';
import { logger } from '../../lib/logger.ts';

export const paymentsRouter = Router();

interface ParsedSignatureHeader {
  timestamp: number;
  signatureHex: string;
}

function parseSignatureHeader(header: string | undefined): ParsedSignatureHeader {
  if (!header) {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature webhook header');
  }
  const parts = header.split(',').map((p) => p.trim());
  let timestampStr = '';
  let signatureHex = '';
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') signatureHex = val.toLowerCase();
  }
  if (!/^\d+$/.test(timestampStr) || !/^[0-9a-f]{64}$/.test(signatureHex)) {
    throw new AppError(
      401,
      'INVALID_SIGNATURE_FORMAT',
      'X-Signature must follow format t=<unix_seconds>,v1=<hex_hmac_sha256>'
    );
  }
  return {
    timestamp: Number(timestampStr),
    signatureHex,
  };
}

function verifyWebhookSignature(rawBody: Buffer, header: string | undefined): number {
  const secret = env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    throw new AppError(
      503,
      'WEBHOOK_SECRET_NOT_CONFIGURED',
      'PAYMENT_WEBHOOK_SECRET is not configured on the server'
    );
  }

  const parsed = parseSignatureHeader(header);
  const nowSec = Math.floor(Date.now() / 1000);
  const skew = Math.abs(nowSec - parsed.timestamp);
  if (skew > env.WEBHOOK_TOLERANCE_SECONDS) {
    throw new AppError(
      401,
      'STALE_SIGNATURE',
      `Webhook timestamp outside allowed ${env.WEBHOOK_TOLERANCE_SECONDS}s tolerance`
    );
  }

  const signedPayload = `${parsed.timestamp}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signatureHex, 'hex');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    metrics.inc('payments_failed_total');
    throw new AppError(401, 'INVALID_SIGNATURE', 'HMAC-SHA256 webhook signature verification failed');
  }

  return parsed.timestamp;
}

paymentsRouter.post(
  '/webhook',
  asyncHandler(async (req, res) => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      throw new AppError(400, 'RAW_BODY_MISSING', 'Unable to read raw request body for verification');
    }

    verifyWebhookSignature(rawBody, req.header('X-Signature'));

    const payload = paymentWebhookSchema.parse(req.body);
    const payloadHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          id: payload.id,
          type: payload.type,
          order_id: payload.data.order_id,
          amount: Number(payload.data.amount.toFixed(2)),
        })
      )
      .digest('hex');

    const result = await prisma.$transaction(async (tx) => {
      // Check existing event ID for replay / conflict protection
      const existingEvent = await tx.paymentWebhookEvent.findUnique({
        where: { eventId: payload.id },
      });
      if (existingEvent) {
        if (existingEvent.payloadHash !== payloadHash) {
          throw new AppError(
            409,
            'WEBHOOK_EVENT_CONFLICT',
            'Event ID was already processed with a different payload'
          );
        }
        const existingOrder = await tx.order.findUnique({
          where: { id: payload.data.order_id },
        });
        return {
          duplicate: true,
          order: existingOrder,
        };
      }

      // Lock the target order row before validating amount and updating payment state
      const orderRows = await tx.$queryRaw<
        Array<{ id: string; status: string; total: string; paymentStatus: string }>
      >`SELECT "id", "status", "total"::text, "paymentStatus" FROM "Order" WHERE "id" = ${payload.data.order_id} FOR UPDATE`;

      if (orderRows.length === 0) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${payload.data.order_id} not found`);
      }
      const orderRow = orderRows[0];
      const expectedTotal = Number(orderRow.total);
      const receivedAmount = Number(payload.data.amount);

      if (Math.abs(expectedTotal - receivedAmount) > 0.01) {
        metrics.inc('payments_failed_total');
        throw new AppError(
          422,
          'PAYMENT_AMOUNT_MISMATCH',
          `Payment amount ${receivedAmount} does not match order total ${expectedTotal}`
        );
      }

      await tx.paymentWebhookEvent.create({
        data: {
          eventId: payload.id,
          eventType: payload.type,
          orderId: orderRow.id,
          amount: receivedAmount,
          payloadHash,
          rawPayload: rawBody.toString('utf8'),
        },
      });

      let nextPaymentStatus: PaymentStatus = PaymentStatus.PENDING;
      if (payload.type === 'payment.succeeded') nextPaymentStatus = PaymentStatus.SUCCEEDED;
      if (payload.type === 'payment.failed') nextPaymentStatus = PaymentStatus.FAILED;
      if (payload.type === 'payment.refunded') nextPaymentStatus = PaymentStatus.REFUNDED;

      // Never downgrade a SUCCEEDED payment via a late FAILED event
      if (
        orderRow.paymentStatus === 'SUCCEEDED' &&
        nextPaymentStatus === PaymentStatus.FAILED
      ) {
        const currentOrder = await tx.order.findUniqueOrThrow({ where: { id: orderRow.id } });
        return { duplicate: true, order: currentOrder };
      }

      const paidTimestamp = nextPaymentStatus === PaymentStatus.SUCCEEDED ? new Date() : undefined;
      const updatedOrder = await tx.order.update({
        where: { id: orderRow.id },
        data: {
          paymentStatus: nextPaymentStatus,
          payment: {
            upsert: {
              update: {
                status: nextPaymentStatus,
                amount: receivedAmount,
                currency: payload.data.currency || 'INR',
                providerRef: payload.data.provider_ref || payload.id,
                webhookEventId: payload.id,
                ...(paidTimestamp ? { paidAt: paidTimestamp } : {}),
              },
              create: {
                status: nextPaymentStatus,
                amount: receivedAmount,
                currency: payload.data.currency || 'INR',
                providerRef: payload.data.provider_ref || payload.id,
                webhookEventId: payload.id,
                ...(paidTimestamp ? { paidAt: paidTimestamp } : {}),
              },
            },
          },
        },
      });

      return { duplicate: false, order: updatedOrder };
    }, { maxWait: 15000, timeout: 30000 });

    if (payload.type === 'payment.succeeded' && !result.duplicate) {
      metrics.inc('payments_succeeded_total');
      logger.info('payment_webhook_succeeded', {
        eventId: payload.id,
        orderId: payload.data.order_id,
      });
      await publishTrackingEvent(payload.data.order_id, 'status', {
        order_id: payload.data.order_id,
        status: result.order?.status ?? 'PLACED',
        payment_status: 'SUCCEEDED',
        updated_at: new Date().toISOString(),
      });
    }

    res.status(200).json({
      received: true,
      duplicate: result.duplicate,
      event_id: payload.id,
      ...(result.order
        ? {
            id: result.order.id,
            status: result.order.status,
            total: Number(result.order.total),
            payment_status: result.order.paymentStatus,
          }
        : {}),
    });
  })
);
