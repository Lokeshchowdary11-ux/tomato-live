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

    const receivedAmountNum = Number(payload.data.amount);
    const now = new Date();
    const webhookRowId = crypto.randomUUID();
    const newPaymentRowId = crypto.randomUUID();
    const currency = payload.data.currency || 'INR';
    const providerRef = payload.data.provider_ref || payload.id;
    const rawPayloadStr = rawBody.toString('utf8');

    let nextPaymentStatus: PaymentStatus = PaymentStatus.PENDING;
    if (payload.type === 'payment.succeeded') nextPaymentStatus = PaymentStatus.SUCCEEDED;
    if (payload.type === 'payment.failed') nextPaymentStatus = PaymentStatus.FAILED;
    if (payload.type === 'payment.refunded') nextPaymentStatus = PaymentStatus.REFUNDED;

    // Single-RTT atomic PostgreSQL CTE: checks replay, locks Order FOR UPDATE, validates amount,
    // inserts PaymentWebhookEvent, guards against SUCCEEDED->FAILED downgrade, updates Order & upserts Payment.
    const rows = await prisma.$queryRaw<
      Array<{
        outcome: string;
        order_id: string | null;
        order_status: string | null;
        order_total: string | null;
        order_payment_status: string | null;
      }>
    >`
      WITH existing_evt AS (
        SELECT "eventId", "payloadHash", "orderId"
        FROM "PaymentWebhookEvent"
        WHERE "eventId" = ${payload.id}
        LIMIT 1
      ),
      locked_order AS (
        SELECT o."id", o."status"::text AS "status", o."total", o."paymentStatus"::text AS "paymentStatus"
        FROM "Order" o
        WHERE o."id" = ${payload.data.order_id}
          AND NOT EXISTS (SELECT 1 FROM existing_evt)
        FOR UPDATE OF o
      ),
      validated AS (
        SELECT
          lo."id",
          lo."status",
          lo."total",
          lo."paymentStatus",
          (ABS(lo."total"::numeric - ${receivedAmountNum}::numeric) <= 0.01) AS "amount_ok",
          (lo."paymentStatus" = 'SUCCEEDED' AND ${nextPaymentStatus}::text = 'FAILED') AS "downgrade_blocked"
        FROM locked_order lo
      ),
      ins_evt AS (
        INSERT INTO "PaymentWebhookEvent" (
          "id", "eventId", "eventType", "orderId", "amount", "payloadHash", "rawPayload", "processedAt"
        )
        SELECT
          ${webhookRowId}, ${payload.id}, ${payload.type}, v."id",
          ${receivedAmountNum}, ${payloadHash}, ${rawPayloadStr}, ${now}
        FROM validated v
        WHERE v."amount_ok" = true
        ON CONFLICT ("eventId") DO NOTHING
        RETURNING "orderId"
      ),
      upd_order AS (
        UPDATE "Order" o
        SET "paymentStatus" = ${nextPaymentStatus}::"PaymentStatus",
            "updatedAt" = ${now}
        FROM validated v
        JOIN ins_evt ie ON ie."orderId" = v."id"
        WHERE o."id" = v."id"
          AND v."downgrade_blocked" = false
        RETURNING o."id", o."status"::text AS "status", o."total"::text AS "total", o."paymentStatus"::text AS "paymentStatus"
      ),
      upsert_payment AS (
        INSERT INTO "Payment" (
          "id", "orderId", "amount", "currency", "status", "providerRef", "webhookEventId", "paidAt", "createdAt", "updatedAt"
        )
        SELECT
          ${newPaymentRowId}, v."id", ${receivedAmountNum}, ${currency}, ${nextPaymentStatus}::"PaymentStatus",
          ${providerRef}, ${payload.id},
          CASE WHEN ${nextPaymentStatus}::text = 'SUCCEEDED' THEN ${now} ELSE NULL END,
          ${now}, ${now}
        FROM validated v
        JOIN ins_evt ie ON ie."orderId" = v."id"
        WHERE v."downgrade_blocked" = false
        ON CONFLICT ("orderId") DO UPDATE SET
          "status" = EXCLUDED."status",
          "amount" = EXCLUDED."amount",
          "currency" = EXCLUDED."currency",
          "providerRef" = EXCLUDED."providerRef",
          "webhookEventId" = EXCLUDED."webhookEventId",
          "paidAt" = COALESCE(EXCLUDED."paidAt", "Payment"."paidAt"),
          "updatedAt" = EXCLUDED."updatedAt"
      ),
      existing_order AS (
        SELECT o."id", o."status"::text AS "status", o."total"::text AS "total", o."paymentStatus"::text AS "paymentStatus"
        FROM "Order" o
        JOIN existing_evt ee ON ee."orderId" = o."id"
        WHERE ee."payloadHash" = ${payloadHash}
      )
      SELECT
        CASE
          WHEN EXISTS (SELECT 1 FROM existing_evt WHERE "payloadHash" <> ${payloadHash}) THEN 'CONFLICT'
          WHEN EXISTS (SELECT 1 FROM existing_evt) THEN 'DUPLICATE'
          WHEN NOT EXISTS (SELECT 1 FROM locked_order) THEN 'ORDER_NOT_FOUND'
          WHEN EXISTS (SELECT 1 FROM validated WHERE "amount_ok" = false) THEN 'AMOUNT_MISMATCH'
          WHEN NOT EXISTS (SELECT 1 FROM ins_evt) THEN 'RACE_DUPLICATE'
          WHEN EXISTS (SELECT 1 FROM validated WHERE "downgrade_blocked" = true) THEN 'DOWNGRADE_IGNORED'
          ELSE 'UPDATED'
        END AS "outcome",
        COALESCE(
          (SELECT "id" FROM upd_order),
          (SELECT "id" FROM existing_order),
          (SELECT "id" FROM validated)
        ) AS "order_id",
        COALESCE(
          (SELECT "status" FROM upd_order),
          (SELECT "status" FROM existing_order),
          (SELECT "status" FROM validated)
        ) AS "order_status",
        COALESCE(
          (SELECT "total" FROM upd_order),
          (SELECT "total" FROM existing_order),
          (SELECT "total"::text FROM validated)
        ) AS "order_total",
        COALESCE(
          (SELECT "paymentStatus" FROM upd_order),
          (SELECT "paymentStatus" FROM existing_order),
          (SELECT "paymentStatus" FROM validated)
        ) AS "order_payment_status"
    `;

    const row = rows[0];
    if (row.outcome === 'CONFLICT') {
      throw new AppError(
        409,
        'WEBHOOK_EVENT_CONFLICT',
        'Event ID was already processed with a different payload'
      );
    }
    if (row.outcome === 'ORDER_NOT_FOUND') {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${payload.data.order_id} not found`);
    }
    if (row.outcome === 'AMOUNT_MISMATCH') {
      metrics.inc('payments_failed_total');
      throw new AppError(
        422,
        'PAYMENT_AMOUNT_MISMATCH',
        `Payment amount ${receivedAmountNum} does not match order total ${row.order_total}`
      );
    }
    if (row.outcome === 'RACE_DUPLICATE') {
      const existing = await prisma.paymentWebhookEvent.findUnique({ where: { eventId: payload.id } });
      if (existing && existing.payloadHash !== payloadHash) {
        throw new AppError(
          409,
          'WEBHOOK_EVENT_CONFLICT',
          'Event ID was already processed with a different payload'
        );
      }
      const existingOrder = await prisma.order.findUnique({ where: { id: payload.data.order_id } });
      res.status(200).json({
        received: true,
        duplicate: true,
        event_id: payload.id,
        ...(existingOrder
          ? {
              id: existingOrder.id,
              status: existingOrder.status,
              total: Number(existingOrder.total),
              payment_status: existingOrder.paymentStatus,
            }
          : {}),
      });
      return;
    }

    const isDuplicate = row.outcome === 'DUPLICATE' || row.outcome === 'DOWNGRADE_IGNORED';

    if (payload.type === 'payment.succeeded' && !isDuplicate) {
      metrics.inc('payments_succeeded_total');
      logger.info('payment_webhook_succeeded', {
        eventId: payload.id,
        orderId: payload.data.order_id,
      });
      void publishTrackingEvent(payload.data.order_id, 'status', {
        order_id: payload.data.order_id,
        status: row.order_status ?? 'PLACED',
        payment_status: 'SUCCEEDED',
        updated_at: now.toISOString(),
      });
    }

    res.status(200).json({
      received: true,
      duplicate: isDuplicate,
      event_id: payload.id,
      ...(row.order_id
        ? {
            id: row.order_id,
            status: row.order_status,
            total: Number(row.order_total),
            payment_status: row.order_payment_status,
          }
        : {}),
    });
  })
);
