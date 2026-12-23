import 'dotenv/config';
import crypto from 'crypto';
import { buildSignedWebhookRequest } from './mock-payment.ts';

/**
 * Real-HTTP Tomato Live Fleet Simulator & Stress Tester.
 * Default: 100 riders, 200 orders, 10 restaurants, 100 customers.
 * Stress mode (--stress): 100 riders, 300 orders within 120 seconds.
 *
 * Exits nonzero if ANY double assignment or rider capacity violation is detected.
 */

const BASE_URL = process.env.API_BASE_URL || 'http://127.0.0.1:3000';
const isStress = process.argv.includes('--stress');
const RIDER_COUNT = Number(process.env.SIM_RIDERS || 100);
const RESTAURANT_COUNT = Number(process.env.SIM_RESTAURANTS || 10);
const CUSTOMER_COUNT = Number(process.env.SIM_CUSTOMERS || 100);
const ORDER_COUNT = Number(process.env.SIM_ORDERS || (isStress ? 300 : 200));
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY || 2);
const CENTER = { lat: 16.3067, lng: 80.4365 };

interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

async function httpJson<T>(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string>; rawBody?: string } = {}
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'x-eval-run': '1',
    ...(options.headers || {}),
  };
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.body !== undefined || options.rawBody !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers,
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined,
  });
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data: data as T };
}

async function fetchMetricsCounters(): Promise<Record<string, number>> {
  try {
    const res = await fetch(`${BASE_URL}/metrics`);
    if (!res.ok) return {};
    const body = await res.text();
    const out: Record<string, number> = {};
    for (const line of body.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const [key, val] = line.trim().split(/\s+/);
      if (key && val !== undefined) {
        out[key] = Number(val);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Math.round(sorted[idx]);
}

async function run() {
  if (!process.env.PAYMENT_WEBHOOK_SECRET) {
    console.error('Error: PAYMENT_WEBHOOK_SECRET must be set to match the target API server.');
    process.exit(1);
  }

  const runStartedAt = Date.now();
  const metricsBefore = await fetchMetricsCounters();

  console.log(`Starting Tomato Live simulator against ${BASE_URL}`);
  console.log(
    `Mode: ${isStress ? 'STRESS (300 orders / <=120s)' : 'DEFAULT (200 orders)'} | Riders: ${RIDER_COUNT} (cap=${RIDER_CAPACITY}) | Orders: ${ORDER_COUNT}`
  );

  const actorRes = await httpJson<EvalActorsResponse>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorRes.status !== 201) {
    console.error('Failed to provision eval actors:', actorRes.status, actorRes.data);
    process.exit(1);
  }

  const { riders, restaurants, customers } = actorRes.data;
  const riderCoords = riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
    activeOrders: new Set<string>(),
  }));

  const assignedRiderByOrder = new Map<string, string>();
  const dispatchLatencies: number[] = [];
  const readyAtByOrder = new Map<string, number>();
  const deliveryTasks: Array<Promise<void>> = [];

  let ordersSubmitted = 0;
  let ordersCreated = 0;
  let ordersAssigned = 0;
  let ordersDelivered = 0;
  let duplicateAssignments = 0;
  let capacityViolations = 0;
  let expiredOfferResponses = 0;
  let failedRequests = 0;
  const sampleErrors: string[] = [];
  const recordError = (step: string, res: { status: number; data: unknown }) => {
    failedRequests += 1;
    if (sampleErrors.length < 10) {
      sampleErrors.push(`${step}:${res.status}:${JSON.stringify(res.data).slice(0, 120)}`);
    }
  };
  let stopLoops = false;
  let isPinging = false;
  let isPollingOffers = false;

  // Initial synchronous 5s ping baseline
  await Promise.all(
    riderCoords.map(async (r) => {
      const res = await httpJson(`/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: { lat: Number(r.lat.toFixed(6)), lng: Number(r.lng.toFixed(6)) },
      });
      if (res.status >= 400) failedRequests += 1;
    })
  );

  // Background 5s GPS ping loop with overlap protection
  const pingInterval = setInterval(() => {
    if (stopLoops || isPinging) return;
    isPinging = true;
    void Promise.all(
      riderCoords.map(async (r) => {
        r.lat += (Math.random() - 0.5) * 0.0012;
        r.lng += (Math.random() - 0.5) * 0.0012;
        const res = await httpJson(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: { lat: Number(r.lat.toFixed(6)), lng: Number(r.lng.toFixed(6)) },
        });
        if (res.status >= 400) recordError('location', res);
      })
    ).finally(() => {
      isPinging = false;
    });
  }, 5000);

  // Background rider offer polling & acceptance loop with overlap protection
  const pollAndAcceptOffers = async () => {
    if (stopLoops || isPollingOffers) return;
    isPollingOffers = true;
    try {
      await Promise.all(
        riderCoords.map(async (r) => {
          const res = await httpJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
            `/api/riders/${r.id}/offers`,
            { token: r.token }
          );
          if (res.status !== 200 || !Array.isArray(res.data.offers)) {
            if (res.status >= 400) recordError('offers', res);
            return;
          }

          for (const offer of res.data.offers) {
            const acc = await httpJson<{
              assignment_id?: string;
              idempotent?: boolean;
              error?: { code?: string };
            }>(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
              method: 'POST',
              token: r.token,
            });
            if (acc.status === 200) {
              const existingRider = assignedRiderByOrder.get(offer.order_id);
              if (existingRider && existingRider !== r.id) {
                duplicateAssignments += 1;
              } else if (!existingRider) {
                assignedRiderByOrder.set(offer.order_id, r.id);
                ordersAssigned += 1;
                const readyTs = readyAtByOrder.get(offer.order_id);
                if (readyTs) dispatchLatencies.push(Date.now() - readyTs);
              }

              if (!r.activeOrders.has(offer.order_id)) {
                r.activeOrders.add(offer.order_id);
                if (r.activeOrders.size > r.capacity) {
                  capacityViolations += 1;
                }

                // Simulate pickup + delivery progression
                const deliveryPromise = (async () => {
                  await new Promise((resolve) => setTimeout(resolve, 600));
                  const pRes = await httpJson(`/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: r.token,
                    body: { status: 'PICKED_UP' },
                  });
                  if (pRes.status !== 200) {
                    recordError('pickup', pRes);
                    return;
                  }
                  await new Promise((resolve) => setTimeout(resolve, 800));
                  const dRes = await httpJson(`/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: r.token,
                    body: { status: 'DELIVERED' },
                  });
                  if (dRes.status === 200) {
                    ordersDelivered += 1;
                    r.activeOrders.delete(offer.order_id);
                  } else {
                    recordError('deliver', dRes);
                  }
                })();
                deliveryTasks.push(deliveryPromise);
              }
            } else if (acc.status === 409 && acc.data?.error?.code === 'OFFER_EXPIRED') {
              expiredOfferResponses += 1;
            }
          }
        })
      );
    } finally {
      isPollingOffers = false;
    }
  };

  const offerInterval = setInterval(() => {
    void pollAndAcceptOffers();
  }, 1000);

  // Submit orders paced smoothly inside the target window
  const totalWindowMs = isStress ? 95000 : 35000;
  const pacingMs = Math.max(40, Math.floor(totalWindowMs / ORDER_COUNT));

  const orderTasks: Array<Promise<void>> = [];
  for (let i = 0; i < ORDER_COUNT; i++) {
    const task = (async () => {
      await new Promise((resolve) => setTimeout(resolve, i * pacingMs));
      const customer = customers[i % customers.length];
      const restaurant = restaurants[i % restaurants.length];
      const total = 250 + (i % 5) * 50;
      ordersSubmitted += 1;

      const created = await httpJson<{ id: string }>('/api/orders', {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': `sim-${crypto.randomUUID()}` },
        body: {
          restaurant_id: restaurant.id,
          total,
          delivery_lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
          delivery_lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
        },
      });
      if (created.status !== 201 && created.status !== 200) {
        recordError('create', created);
        return;
      }
      ordersCreated += 1;
      const orderId = created.data.id;

      // Signed payment webhook
      const webhook = buildSignedWebhookRequest({
        orderId,
        amount: total,
        type: 'payment.succeeded',
      });
      const payRes = await httpJson('/api/payments/webhook', {
        method: 'POST',
        rawBody: webhook.rawBody,
        headers: { 'X-Signature': webhook.signatureHeader },
      });
      if (payRes.status !== 200) {
        recordError('webhook', payRes);
        return;
      }

      // Kitchen accepts & marks READY
      const accRes = await httpJson(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      });
      if (accRes.status !== 200) {
        recordError('accept_kitchen', accRes);
        return;
      }

      const readyRes = await httpJson(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'READY' },
      });
      if (readyRes.status !== 200) {
        recordError('ready', readyRes);
        return;
      }
      readyAtByOrder.set(orderId, Date.now());
    })();
    orderTasks.push(task);
  }

  await Promise.all(orderTasks);

  // Wait up to 22 seconds for remaining dispatch & delivery tasks to drain
  const drainDeadline = Date.now() + 22000;
  while (Date.now() < drainDeadline && ordersDelivered < ordersCreated) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  stopLoops = true;
  clearInterval(pingInterval);
  clearInterval(offerInterval);
  await Promise.allSettled(deliveryTasks);

  const totalExecutionMs = Date.now() - runStartedAt;
  const metricsAfter = await fetchMetricsCounters();
  const offersCreatedDelta =
    (metricsAfter.tomato_dispatch_offers_created_total || 0) -
    (metricsBefore.tomato_dispatch_offers_created_total || 0);
  const assignmentsDelta =
    (metricsAfter.tomato_dispatch_assignments_total || 0) -
    (metricsBefore.tomato_dispatch_assignments_total || 0);

  dispatchLatencies.sort((a, b) => a - b);
  const avgLatencyMs =
    dispatchLatencies.length > 0
      ? Math.round(dispatchLatencies.reduce((s, v) => s + v, 0) / dispatchLatencies.length)
      : 0;
  const p50LatencyMs = percentile(dispatchLatencies, 0.5);
  const p95LatencyMs = percentile(dispatchLatencies, 0.95);
  const p99LatencyMs = percentile(dispatchLatencies, 0.99);
  const ordersPerMinute = Number(((ordersDelivered / (totalExecutionMs / 1000)) * 60).toFixed(1));

  console.log('\n=== Tomato Live Simulator Report ===');
  console.log(`Orders submitted:      ${ordersSubmitted}`);
  console.log(`Orders created:        ${ordersCreated}`);
  console.log(`Orders assigned:       ${ordersAssigned}`);
  console.log(`Orders delivered:      ${ordersDelivered}`);
  console.log(`Duplicate assignments: ${duplicateAssignments}`);
  console.log(`Capacity violations:   ${capacityViolations}`);
  console.log(`Expired offers (client): ${expiredOfferResponses}`);
  console.log(`Server offers delta:   ${offersCreatedDelta} created / ${assignmentsDelta} assigned`);
  console.log(`Avg dispatch latency:  ${avgLatencyMs} ms (server avg: ${metricsAfter.tomato_dispatch_latency_avg_ms ?? 0} ms)`);
  console.log(`P50 dispatch latency:  ${p50LatencyMs} ms`);
  console.log(`P95 dispatch latency:  ${p95LatencyMs} ms (server p95: ${metricsAfter.tomato_dispatch_latency_p95_ms ?? 0} ms)`);
  console.log(`P99 dispatch latency:  ${p99LatencyMs} ms`);
  console.log(`Failed requests:       ${failedRequests}`);
  if (sampleErrors.length > 0) {
    console.log('Sample errors:');
    sampleErrors.forEach((e) => console.log(`  - ${e}`));
  }
  console.log(`Total execution time:  ${totalExecutionMs} ms (${(totalExecutionMs / 1000).toFixed(2)}s)`);
  console.log(`Throughput:            ${ordersPerMinute} delivered orders/min`);
  const targetMet =
    totalExecutionMs <= 120000 &&
    ordersDelivered === ordersSubmitted &&
    duplicateAssignments === 0 &&
    capacityViolations === 0 &&
    failedRequests === 0;
  console.log(`120s target met:       ${targetMet ? 'YES' : 'NO'}`);
  console.log('====================================\n');

  if (duplicateAssignments > 0 || capacityViolations > 0) {
    console.error('INVARIANT VIOLATION DETECTED');
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Simulator fatal error:', err);
  process.exit(1);
});
