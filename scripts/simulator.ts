import 'dotenv/config';
import crypto from 'crypto';
import { buildSignedWebhookRequest } from './mock-payment.ts';

/**
 * Real-HTTP Tomato Live Fleet Simulator & Stress Tester.
 * Default: 100 riders, 200 orders, 10 restaurants, 100 customers.
 * Stress mode (--stress): 100 riders, 300 orders over 2 minutes.
 *
 * Exits nonzero if ANY double assignment or rider capacity violation is detected.
 */

const BASE_URL = process.env.API_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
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
    body: options.rawBody !== undefined ? options.rawBody : options.body !== undefined ? JSON.stringify(options.body) : undefined,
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

async function run() {
  if (!process.env.PAYMENT_WEBHOOK_SECRET) {
    console.error('Error: PAYMENT_WEBHOOK_SECRET must be set to match the target API server.');
    process.exit(1);
  }

  console.log(`Starting Tomato Live simulator against ${BASE_URL}`);
  console.log(`Mode: ${isStress ? 'STRESS (300 orders / 2 min)' : 'DEFAULT (200 orders)'} | Riders: ${RIDER_COUNT} | Orders: ${ORDER_COUNT}`);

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

  let ordersCreated = 0;
  let ordersAssigned = 0;
  let ordersDelivered = 0;
  let duplicateAssignments = 0;
  let capacityViolations = 0;
  let failedRequests = 0;
  let stopLoops = false;

  // Background 5s GPS ping loop
  const pingInterval = setInterval(() => {
    if (stopLoops) return;
    void Promise.all(
      riderCoords.map(async (r) => {
        r.lat += (Math.random() - 0.5) * 0.0012;
        r.lng += (Math.random() - 0.5) * 0.0012;
        const res = await httpJson(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: { lat: Number(r.lat.toFixed(6)), lng: Number(r.lng.toFixed(6)) },
        });
        if (res.status >= 400) failedRequests += 1;
      })
    );
  }, 5000);

  // Background rider offer polling & acceptance loop
  const offerInterval = setInterval(() => {
    if (stopLoops) return;
    void Promise.all(
      riderCoords.map(async (r) => {
        const res = await httpJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${r.id}/offers`,
          { token: r.token }
        );
        if (res.status !== 200 || !Array.isArray(res.data.offers)) return;

        for (const offer of res.data.offers) {
          const acc = await httpJson<{ assignment_id?: string }>(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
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

            r.activeOrders.add(offer.order_id);
            if (r.activeOrders.size > r.capacity) {
              capacityViolations += 1;
            }

            // Simulate pickup + delivery progression
            setTimeout(async () => {
              const pRes = await httpJson(`/api/orders/${offer.order_id}/status`, {
                method: 'POST',
                token: r.token,
                body: { status: 'PICKED_UP' },
              });
              if (pRes.status === 200) {
                setTimeout(async () => {
                  const dRes = await httpJson(`/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: r.token,
                    body: { status: 'DELIVERED' },
                  });
                  if (dRes.status === 200) {
                    ordersDelivered += 1;
                    r.activeOrders.delete(offer.order_id);
                  }
                }, 1200);
              }
            }, 800);
          }
        }
      })
    );
  }, 1500);

  // Submit orders paced across duration (2 minutes in stress mode, ~40s default)
  const totalWindowMs = isStress ? 110000 : 35000;
  const pacingMs = Math.max(40, Math.floor(totalWindowMs / ORDER_COUNT));

  const orderTasks: Array<Promise<void>> = [];
  for (let i = 0; i < ORDER_COUNT; i++) {
    const task = (async () => {
      await new Promise((resolve) => setTimeout(resolve, i * pacingMs));
      const customer = customers[i % customers.length];
      const restaurant = restaurants[i % restaurants.length];
      const total = 250 + (i % 5) * 50;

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
        failedRequests += 1;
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
        failedRequests += 1;
        return;
      }

      // Kitchen accepts & marks READY
      const accRes = await httpJson(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      });
      if (accRes.status !== 200) {
        failedRequests += 1;
        return;
      }

      const readyRes = await httpJson(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'READY' },
      });
      if (readyRes.status !== 200) {
        failedRequests += 1;
        return;
      }
      readyAtByOrder.set(orderId, Date.now());
    })();
    orderTasks.push(task);
  }

  await Promise.all(orderTasks);
  // Allow final dispatch/delivery cycle to settle
  await new Promise((resolve) => setTimeout(resolve, 15000));
  stopLoops = true;
  clearInterval(pingInterval);
  clearInterval(offerInterval);

  dispatchLatencies.sort((a, b) => a - b);
  const avgLatencyMs =
    dispatchLatencies.length > 0
      ? Math.round(dispatchLatencies.reduce((s, v) => s + v, 0) / dispatchLatencies.length)
      : 0;
  const p95LatencyMs =
    dispatchLatencies.length > 0
      ? Math.round(dispatchLatencies[Math.min(dispatchLatencies.length - 1, Math.floor(dispatchLatencies.length * 0.95))])
      : 0;

  console.log('\n=== Tomato Live Simulator Report ===');
  console.log(`Orders created:        ${ordersCreated}`);
  console.log(`Orders assigned:       ${ordersAssigned}`);
  console.log(`Orders delivered:      ${ordersDelivered}`);
  console.log(`Duplicate assignments: ${duplicateAssignments}`);
  console.log(`Capacity violations:   ${capacityViolations}`);
  console.log(`Avg dispatch latency:  ${avgLatencyMs} ms`);
  console.log(`P95 dispatch latency:  ${p95LatencyMs} ms`);
  console.log(`Failed requests:       ${failedRequests}`);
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
