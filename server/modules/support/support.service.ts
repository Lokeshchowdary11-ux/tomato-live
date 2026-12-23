import { GoogleGenAI } from '@google/genai';
import type { DelayReasonCode } from '@prisma/client';
import { prisma } from '../../lib/prisma.ts';
import { env } from '../../config/env.ts';
import { AppError } from '../../lib/errors.ts';
import {
  ensureRedisConnected,
  getRedis,
  isRedisQuotaError,
  markRedisQuotaExceeded,
  REDIS_KEYS,
} from '../../lib/redis.ts';
import { calculateDeliveryEta } from '../../../src/shared/types.ts';
import type { AuthTokenPayload } from '../../middleware/auth.ts';
import { logger } from '../../lib/logger.ts';

function getGeminiClient(): GoogleGenAI | null {
  if (!env.GEMINI_API_KEY) return null;
  return new GoogleGenAI({
    apiKey: env.GEMINI_API_KEY,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

async function authorizeOrderAccess(orderId: string, user: AuthTokenPayload) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true, avgPrepMins: true } },
      payment: true,
      assignment: {
        include: {
          rider: {
            include: { user: { select: { name: true } } },
          },
        },
      },
      history: { orderBy: { createdAt: 'asc' } },
      dispatchAttempts: { orderBy: { createdAt: 'asc' } },
      offers: { orderBy: { createdAt: 'desc' }, take: 10 },
    },
  });

  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }

  const allowed =
    user.role === 'ADMIN' ||
    (user.role === 'CUSTOMER' && user.customerId === order.customerId) ||
    (user.role === 'RESTAURANT' && user.restaurantId === order.restaurantId) ||
    (user.role === 'RIDER' && user.riderId === order.assignment?.riderId);

  if (!allowed) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this order');
  }

  return order;
}

type AuthorizedOrderSnapshot = Awaited<ReturnType<typeof authorizeOrderAccess>>;

async function executeSupportTool(
  name: string,
  order: AuthorizedOrderSnapshot
): Promise<Record<string, unknown>> {
  const nowMs = Date.now();

  const resolveFreshRiderLocation = async () => {
    if (!order.assignment?.rider) return null;
    let lat = order.assignment.rider.lastLat;
    let lng = order.assignment.rider.lastLng;
    let lastSeenMs = order.assignment.rider.lastSeenAt?.getTime() ?? 0;

    const redis = getRedis();
    if (await ensureRedisConnected(redis)) {
      try {
        const meta = await redis.hgetall(REDIS_KEYS.riderMeta(order.assignment.rider.id));
        if (meta.lat && meta.lng) {
          const pLat = Number(meta.lat);
          const pLng = Number(meta.lng);
          if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
            lat = pLat;
            lng = pLng;
          }
        }
        if (meta.lastSeenMs) {
          lastSeenMs = Math.max(lastSeenMs, Number(meta.lastSeenMs));
        }
      } catch (err) {
        if (isRedisQuotaError(err)) {
          markRedisQuotaExceeded('support_location', err instanceof Error ? err.message : String(err));
        }
      }
    }

    const isOffline =
      lastSeenMs === 0 || nowMs - lastSeenMs > env.RIDER_OFFLINE_SECONDS * 1000;

    return {
      rider_id: order.assignment.rider.id,
      rider_name: order.assignment.rider.user.name,
      lat,
      lng,
      last_seen_at: lastSeenMs ? new Date(lastSeenMs).toISOString() : null,
      is_offline: isOffline,
    };
  };

  switch (name) {
    case 'get_order_status':
      return {
        order_id: order.id,
        status: order.status,
        total: Number(order.total),
        restaurant_name: order.restaurant.name,
        payment_status: order.paymentStatus,
        rider_assigned: Boolean(order.assignment),
        cancellation_reason: order.cancellationReason,
      };

    case 'get_order_timeline':
      return {
        order_id: order.id,
        placed_at: order.placedAt.toISOString(),
        accepted_at: order.acceptedAt?.toISOString() ?? null,
        ready_at: order.readyAt?.toISOString() ?? null,
        picked_up_at: order.pickedUpAt?.toISOString() ?? null,
        delivered_at: order.deliveredAt?.toISOString() ?? null,
        cancelled_at: order.cancelledAt?.toISOString() ?? null,
        events: order.history.map((h) => ({
          from: h.fromStatus,
          to: h.toStatus,
          role: h.actorRole,
          reason: h.reason,
          at: h.createdAt.toISOString(),
        })),
      };

    case 'get_assigned_rider':
      if (!order.assignment) {
        return { assigned: false, rider: null };
      }
      return {
        assigned: true,
        rider_id: order.assignment.rider.id,
        name: order.assignment.rider.user.name,
        vehicle_type: order.assignment.rider.vehicleType,
        assigned_at: order.assignment.assignedAt.toISOString(),
        distance_to_pickup_km: order.assignment.distanceToPickupKm,
      };

    case 'get_latest_rider_location': {
      const loc = await resolveFreshRiderLocation();
      if (!loc || loc.lat == null || loc.lng == null) {
        return {
          available: false,
          message: 'Rider coordinates are currently unavailable',
        };
      }
      return { available: true, ...loc };
    }

    case 'calculate_order_eta': {
      const loc = await resolveFreshRiderLocation();
      const eta = calculateDeliveryEta({
        status: order.status,
        riderLat: loc?.lat ?? null,
        riderLng: loc?.lng ?? null,
        restaurantLat: order.restaurant.lat,
        restaurantLng: order.restaurant.lng,
        deliveryLat: order.deliveryLat,
        deliveryLng: order.deliveryLng,
        averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
      });
      return {
        available: eta.etaSeconds !== null,
        eta_seconds: eta.etaSeconds,
        distance_remaining_km: eta.distanceRemainingKm,
        model: `Haversine straight-line estimate at ${env.AVERAGE_RIDER_SPEED_KMH} km/h`,
      };
    }

    case 'get_dispatch_attempts':
      return {
        order_id: order.id,
        attempts_count: order.dispatchAttempts.length,
        offers_count: order.offers.length,
        expired_offers: order.offers.filter((o) => o.status === 'EXPIRED').length,
        rejected_offers: order.offers.filter((o) => o.status === 'REJECTED').length,
        attempts: order.dispatchAttempts.map((a) => ({
          attempt_number: a.attemptNumber,
          radius_km: a.radiusKm,
          candidates_seen: a.candidatesSeen,
          status: a.status,
          latency_ms: a.latencyMs,
          reason: a.reason,
          at: a.createdAt.toISOString(),
        })),
      };

    case 'get_payment_status':
      return {
        order_id: order.id,
        payment_status: order.paymentStatus,
        amount: Number(order.payment?.amount ?? order.total),
        currency: order.payment?.currency ?? 'INR',
        paid_at: order.payment?.paidAt?.toISOString() ?? null,
        webhook_event_id: order.payment?.webhookEventId ?? null,
      };

    case 'classify_delay_reason': {
      const loc = await resolveFreshRiderLocation();
      const expiredCount = order.offers.filter((o) => o.status === 'EXPIRED').length;
      const noRiderCount = order.dispatchAttempts.filter((a) => a.status === 'NO_RIDER_FOUND').length;
      const prepMinutes = order.acceptedAt
        ? (Date.now() - order.acceptedAt.getTime()) / 60000
        : 0;
      const deliveryMinutes = order.pickedUpAt
        ? (Date.now() - order.pickedUpAt.getTime()) / 60000
        : 0;

      let reasonCode: DelayReasonCode = 'NO_DELAY';
      let explanation = 'Order is progressing normally within expected thresholds.';

      if (order.paymentStatus !== 'SUCCEEDED' && order.status === 'PLACED') {
        reasonCode = 'PAYMENT_PENDING';
        explanation = `Payment status is ${order.paymentStatus}; the restaurant cannot accept until payment succeeds.`;
      } else if (order.status === 'ACCEPTED' && prepMinutes > order.restaurant.avgPrepMins + 5) {
        reasonCode = 'RESTAURANT_PREPARATION_DELAY';
        explanation = `Order has been in preparation for ${Math.round(prepMinutes)} min (typical prep: ${order.restaurant.avgPrepMins} min).`;
      } else if (order.status === 'READY' && !order.assignment && noRiderCount > 0) {
        reasonCode = 'NO_RIDER_AVAILABLE';
        explanation = `Dispatch recorded ${noRiderCount} search attempt(s) with no eligible nearby rider available.`;
      } else if (order.status === 'READY' && !order.assignment && expiredCount > 0) {
        reasonCode = 'DISPATCH_TIMEOUT';
        explanation = `${expiredCount} rider delivery offer(s) expired after ${env.OFFER_TIMEOUT_SECONDS}s without acceptance.`;
      } else if (order.assignment && loc?.is_offline && order.status !== 'DELIVERED') {
        reasonCode = 'RIDER_OFFLINE';
        explanation = `Assigned rider has not sent a GPS update within the last ${env.RIDER_OFFLINE_SECONDS} seconds.`;
      } else if (order.status === 'PICKED_UP' && deliveryMinutes > 25) {
        reasonCode = 'DELIVERY_IN_PROGRESS_DELAY';
        explanation = `Order has been in transit for ${Math.round(deliveryMinutes)} minutes after pickup.`;
      } else if (order.status === 'READY' && !order.assignment) {
        reasonCode = 'UNKNOWN';
        explanation = 'Order is marked READY and awaiting rider assignment.';
      }

      return {
        reason_code: reasonCode,
        explanation,
        evidence: {
          order_status: order.status,
          payment_status: order.paymentStatus,
          prep_minutes: Number(prepMinutes.toFixed(1)),
          delivery_minutes: Number(deliveryMinutes.toFixed(1)),
          no_rider_attempts: noRiderCount,
          expired_offers: expiredCount,
          rider_offline: loc?.is_offline ?? null,
        },
      };
    }

    default:
      return { error: `Unknown support tool: ${name}` };
  }
}

const SUPPORT_TOOLS = [
  {
    type: 'function' as const,
    name: 'get_order_status',
    description: 'Fetch the current order status, total, payment status, and whether a rider is assigned.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_order_timeline',
    description: 'Fetch order timestamps and full status transition history.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_assigned_rider',
    description: 'Get details for the rider assigned to this order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_latest_rider_location',
    description: 'Get the latest real-time GPS coordinates and online status of the assigned rider.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'calculate_order_eta',
    description: 'Calculate remaining distance and ETA using Haversine distance from real coordinates.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_dispatch_attempts',
    description: 'Inspect dispatch search attempts, expired offers, and rejected offers for the order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_payment_status',
    description: 'Check authoritative payment verification status from the database.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
  {
    type: 'function' as const,
    name: 'classify_delay_reason',
    description: 'Classify the operational delay reason using measurable database and GPS evidence.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', description: 'The order UUID' } },
      required: ['order_id'],
    },
  },
];

const SYSTEM_INSTRUCTION = `You are Tomato Live Customer Support.
Answer customer and operations questions strictly using verified facts returned by your backend tools.
Rules:
1. Never invent or guess traffic conditions, rider coordinates, payment status, or ETA.
2. If location, rider, or ETA data is unavailable, state clearly that it is unavailable.
3. Always call the relevant tool(s) before answering, including classify_delay_reason when asked why an order is late.
4. Keep replies concise, calm, and factual (2-4 sentences).`;

export interface SupportAskResult {
  order_id: string;
  answer: string;
  delay_classification: {
    reason_code: DelayReasonCode;
    explanation: string;
    evidence: Record<string, unknown>;
  };
  tools_used: string[];
  source: 'GEMINI' | 'DETERMINISTIC_FALLBACK';
}

export async function askSupportAgent(params: {
  orderId: string;
  question: string;
  user: AuthTokenPayload;
}): Promise<SupportAskResult> {
  const { orderId, question, user } = params;

  // Enforce ownership and fetch authoritative order snapshot once per support turn
  const order = await authorizeOrderAccess(orderId, user);

  // Always compute grounded delay classification from live DB state for persistence & fallback
  const delayData = (await executeSupportTool('classify_delay_reason', order)) as {
    reason_code: DelayReasonCode;
    explanation: string;
    evidence: Record<string, unknown>;
  };

  const toolsUsed: string[] = [];
  let finalAnswer: string | null = null;
  let source: 'GEMINI' | 'DETERMINISTIC_FALLBACK' = 'DETERMINISTIC_FALLBACK';

  const ai = getGeminiClient();
  if (ai) {
    try {
      const prompt = `Order ID: ${orderId}\nCustomer Question: ${question}`;
      let interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: prompt,
        system_instruction: SYSTEM_INSTRUCTION,
        tools: SUPPORT_TOOLS,
        generation_config: { thinking_level: 'low' },
        store: true,
      });

      // Bounded tool-calling loop (up to 4 continuation turns)
      for (let round = 0; round < 4; round++) {
        const calls = (interaction.steps ?? []).filter(
          (step): step is Extract<typeof step, { type: 'function_call' }> =>
            step.type === 'function_call'
        );
        if (calls.length === 0) break;

        const resultSteps = await Promise.all(
          calls.map(async (call) => {
            toolsUsed.push(call.name);
            // Always pin tool execution to the authorized order snapshot so prompt injection cannot pivot
            const toolOutput = await executeSupportTool(call.name, order);
            return {
              type: 'function_result' as const,
              call_id: call.id,
              name: call.name,
              result: JSON.stringify(toolOutput),
            };
          })
        );

        interaction = await ai.interactions.create({
          model: 'gemini-helium',
          previous_interaction_id: interaction.id,
          input: resultSteps,
          system_instruction: SYSTEM_INSTRUCTION,
          tools: SUPPORT_TOOLS,
          generation_config: { thinking_level: 'low' },
          store: true,
        });
      }

      const text = interaction.output_text?.trim();
      if (text) {
        finalAnswer = text;
        source = 'GEMINI';
      }
    } catch (err) {
      logger.warn('gemini_support_fallback', {
        orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Deterministic database-grounded fallback if Gemini API key is missing or unreachable
  if (!finalAnswer) {
    const [statusData, paymentData, riderData, locationData, etaData] = await Promise.all([
      executeSupportTool('get_order_status', order),
      executeSupportTool('get_payment_status', order),
      executeSupportTool('get_assigned_rider', order),
      executeSupportTool('get_latest_rider_location', order),
      executeSupportTool('calculate_order_eta', order),
    ]);
    toolsUsed.push(
      'get_order_status',
      'get_payment_status',
      'get_assigned_rider',
      'get_latest_rider_location',
      'calculate_order_eta',
      'classify_delay_reason'
    );

    const status = String(statusData.status);
    const payStatus = String(paymentData.payment_status);
    const riderAssigned = Boolean(riderData.assigned);
    const riderName = riderData.name ? String(riderData.name) : null;
    const locAvailable = Boolean(locationData.available);
    const etaSec = typeof etaData.eta_seconds === 'number' ? etaData.eta_seconds : null;
    const distKm = typeof etaData.distance_remaining_km === 'number' ? etaData.distance_remaining_km : null;

    const parts: string[] = [
      `Order ${orderId.slice(0, 8)} is currently ${status} (payment: ${payStatus}).`,
    ];
    if (riderAssigned) {
      parts.push(
        `Rider ${riderName || 'assigned'}${locAvailable ? ` was last located at (${locationData.lat}, ${locationData.lng})` : ' has no live GPS coordinates available yet'}.`
      );
    } else {
      parts.push('No rider has been assigned yet.');
    }
    if (etaSec !== null && distKm !== null) {
      parts.push(
        `Estimated arrival is approximately ${Math.ceil(etaSec / 60)} minute(s) (${distKm} km remaining, Haversine model).`
      );
    } else {
      parts.push('Live ETA is currently unavailable because rider GPS coordinates are not yet available.');
    }
    parts.push(`Operational assessment (${delayData.reason_code}): ${delayData.explanation}`);
    finalAnswer = parts.join(' ');
  }

  // Persist structured delay classification for the Admin operations dashboard
  await prisma.delayClassification.create({
    data: {
      orderId,
      reasonCode: delayData.reason_code,
      explanation: delayData.explanation,
      evidence: delayData.evidence as object,
      question,
      source,
    },
  });

  return {
    order_id: orderId,
    answer: finalAnswer,
    delay_classification: delayData,
    tools_used: Array.from(new Set(toolsUsed)),
    source,
  };
}
