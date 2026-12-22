import 'dotenv/config';
import crypto from 'crypto';

/**
 * Generates and sends a properly HMAC-SHA256 signed payment webhook event.
 * Usage: npx tsx scripts/mock-payment.ts <order_id> <amount> [event_type] [event_id]
 */
export function buildSignedWebhookRequest(params: {
  orderId: string;
  amount: number;
  type?: 'payment.succeeded' | 'payment.failed' | 'payment.refunded';
  eventId?: string;
  secret?: string;
  timestampSec?: number;
}) {
  const secret = params.secret || process.env.PAYMENT_WEBHOOK_SECRET || '';
  if (!secret) {
    throw new Error('PAYMENT_WEBHOOK_SECRET must be set in environment');
  }
  const timestamp = params.timestampSec ?? Math.floor(Date.now() / 1000);
  const bodyObj = {
    id: params.eventId || `evt_${crypto.randomBytes(6).toString('hex')}`,
    type: params.type || 'payment.succeeded',
    data: {
      order_id: params.orderId,
      amount: params.amount,
    },
  };
  const rawBody = JSON.stringify(bodyObj);
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');

  return {
    rawBody,
    signatureHeader: `t=${timestamp},v1=${v1}`,
    eventId: bodyObj.id,
  };
}

async function main() {
  const [, , orderId, amountArg, eventTypeArg, eventIdArg] = process.argv;
  if (!orderId || !amountArg) {
    console.error('Usage: npx tsx scripts/mock-payment.ts <order_id> <amount> [payment.succeeded|payment.failed|payment.refunded] [event_id]');
    process.exit(1);
  }
  const baseUrl = process.env.API_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
  const amount = Number(amountArg);
  const type = (eventTypeArg || 'payment.succeeded') as 'payment.succeeded' | 'payment.failed' | 'payment.refunded';

  const { rawBody, signatureHeader, eventId } = buildSignedWebhookRequest({
    orderId,
    amount,
    type,
    eventId: eventIdArg,
  });

  const res = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': signatureHeader,
    },
    body: rawBody,
  });

  const text = await res.text();
  console.log(`Event ${eventId} -> HTTP ${res.status}: ${text}`);
  if (!res.ok) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
