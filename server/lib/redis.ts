import Redis, { type RedisOptions } from 'ioredis';
import {
  env,
  detectRedisProvider,
  getRuntimeRedisUrl,
  validateRedisUrl,
  type RedisProviderKind,
} from '../config/env.ts';
import { logger } from './logger.ts';

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  riderSampleAt: (riderId: string) => `rider:sample:${riderId}`,
  trackingChannel: (orderId: string) => `tracking:order:${orderId}`,
  trackingPattern: 'tracking:order:*',
  adminEventsChannel: 'admin:events',
  rateLimit: (bucket: string, id: string) => `rl:${bucket}:${id}`,
} as const;

let sharedRedis: Redis | null = null;
let sharedPub: Redis | null = null;
let sharedSub: Redis | null = null;
let sharedSubPatternActive = false;
let sharedSubConnectPromise: Promise<boolean> | null = null;
const trackingListeners = new Map<string, Set<(channel: string, rawMessage: string) => void>>();

let redisCooldownUntilMs = 0;
let redisQuotaCooldownUntilMs = 0;
let loggedRedisOfflineOnce = false;
let loggedRedisQuotaOnce = false;
const REDIS_RETRY_COOLDOWN_MS = 30000;
const REDIS_QUOTA_COOLDOWN_MS = 300000;

let lastConfiguredRedisUrl = getRuntimeRedisUrl();

function syncRuntimeRedisUrl(): string {
  const current = getRuntimeRedisUrl();
  if (current !== lastConfiguredRedisUrl) {
    lastConfiguredRedisUrl = current;
    redisCooldownUntilMs = 0;
    redisQuotaCooldownUntilMs = 0;
    loggedRedisOfflineOnce = false;
    loggedRedisQuotaOnce = false;
    lastWriteProbeOkAtMs = 0;
    lastWriteProbeError = null;
    sharedSubPatternActive = false;
    if (sharedRedis) {
      sharedRedis.disconnect(false);
      sharedRedis = null;
    }
    if (sharedPub) {
      sharedPub.disconnect(false);
      sharedPub = null;
    }
    if (sharedSub) {
      sharedSub.disconnect(false);
      sharedSub = null;
    }
  }
  return current;
}

export function redactRedisError(message: string): string {
  return message
    .replace(/((?:rediss?:)?\/\/[^:\s/]*:)[^@\s]+(@)/gi, '$1[REDACTED]$2')
    .replace(/([?&](?:password|auth|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/%22/gi, '"');
}

function isConnRefused(err: Error): boolean {
  const code = (err as { code?: string }).code;
  return code === 'ECONNREFUSED' || err.message.includes('ECONNREFUSED') || code === 'ENOENT';
}

export function isRedisQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /max requests limit exceeded|max daily requests|max number of clients reached|OOM command not allowed/i.test(
    msg
  );
}

export function markRedisQuotaExceeded(source: string, message?: string): void {
  redisQuotaCooldownUntilMs = Date.now() + REDIS_QUOTA_COOLDOWN_MS;
  if (!loggedRedisQuotaOnce) {
    loggedRedisQuotaOnce = true;
    logger.warn('redis_quota_exceeded', {
      source,
      cooldownSeconds: REDIS_QUOTA_COOLDOWN_MS / 1000,
      message: message ? redactRedisError(message) : 'Redis resource limit exceeded',
    });
  }
}

export function isRedisQuotaCoolingDown(): boolean {
  if (Date.now() < redisQuotaCooldownUntilMs) {
    return true;
  }
  loggedRedisQuotaOnce = false;
  return false;
}

function parseRedisOptions(): RedisOptions | null {
  const activeUrl = syncRuntimeRedisUrl();
  const inspection = validateRedisUrl(process.env.REDIS_URL);
  if (!inspection.valid) {
    return null;
  }
  try {
    const parsed = new URL(activeUrl);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      return null;
    }
    const useTls =
      parsed.protocol === 'rediss:' ||
      env.REDIS_TLS ||
      parsed.searchParams.get('tls') === 'true' ||
      parsed.searchParams.get('ssl') === 'true';
    const dbPath = parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0;

    return {
      host: parsed.hostname,
      port: Number(parsed.port || 6379),
      ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
      db: Number.isFinite(dbPath) ? dbPath : 0,
      ...(useTls
        ? {
            tls: {
              servername: parsed.hostname,
              rejectUnauthorized: env.REDIS_TLS_REJECT_UNAUTHORIZED,
            },
          }
        : {}),
    };
  } catch {
    return null;
  }
}

function buildRedisClient(name: string, opts: { forPubSub?: boolean } = {}): Redis {
  const parsedOpts = parseRedisOptions();
  const baseOpts: RedisOptions = parsedOpts ?? { host: '127.0.0.1', port: 6379 };

  if (!parsedOpts && !loggedRedisOfflineOnce) {
    loggedRedisOfflineOnce = true;
    logger.warn('redis_url_invalid', {
      client: name,
      message: 'REDIS_URL is malformed; expected redis:// or rediss:// URL without surrounding quotes.',
    });
  }

  const client = new Redis({
    ...baseOpts,
    lazyConnect: true,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: opts.forPubSub ? null : 1,
    connectTimeout: 5000,
    keepAlive: 30000,
    retryStrategy: () => null,
  });
  client.on('error', (err) => {
    if (isRedisQuotaError(err)) {
      markRedisQuotaExceeded(name, err.message);
      return;
    }
    if (isConnRefused(err)) {
      redisCooldownUntilMs = Date.now() + REDIS_RETRY_COOLDOWN_MS;
      if (!loggedRedisOfflineOnce) {
        loggedRedisOfflineOnce = true;
        logger.warn('redis_unavailable', {
          client: name,
          message: 'Redis is not reachable at REDIS_URL; retrying lazily on demand.',
        });
      }
      return;
    }
    logger.debug('redis_client_error', { client: name, message: redactRedisError(err.message) });
  });
  client.on('ready', () => {
    redisCooldownUntilMs = 0;
    loggedRedisOfflineOnce = false;
  });
  return client;
}

export function getRedis(): Redis {
  syncRuntimeRedisUrl();
  if (!sharedRedis) {
    sharedRedis = buildRedisClient('primary');
  }
  return sharedRedis;
}

export function getRedisPublisher(): Redis {
  syncRuntimeRedisUrl();
  if (!sharedPub) {
    sharedPub = buildRedisClient('publisher');
  }
  return sharedPub;
}

export function createRedisSubscriber(): Redis {
  return buildRedisClient('subscriber', { forPubSub: true });
}

function attachSharedSubscriberListeners(sub: Redis) {
  sub.on('pmessage', (_pattern: string, channel: string, rawMessage: string) => {
    const handlers = trackingListeners.get(channel);
    if (!handlers || handlers.size === 0) return;
    for (const handler of handlers) {
      try {
        handler(channel, rawMessage);
      } catch {
        // Isolate subscriber handler errors
      }
    }
  });
  sub.on('end', () => {
    sharedSubPatternActive = false;
  });
  sub.on('close', () => {
    sharedSubPatternActive = false;
  });
}

/**
 * Shared Redis Pub/Sub multiplexer for all SSE tracking streams on this server process.
 * Uses a single `PSUBSCRIBE tracking:order:*` TCP connection instead of 1 connection per SSE tab,
 * keeping Redis Cloud free-plan connection usage minimal.
 */
export async function subscribeToOrderTracking(
  orderId: string,
  handler: (channel: string, rawMessage: string) => void
): Promise<{ subscribed: boolean; unsubscribe: () => void }> {
  const channel = REDIS_KEYS.trackingChannel(orderId);
  let set = trackingListeners.get(channel);
  if (!set) {
    set = new Set();
    trackingListeners.set(channel, set);
  }
  set.add(handler);

  const unsubscribe = () => {
    const currentSet = trackingListeners.get(channel);
    if (!currentSet) return;
    currentSet.delete(handler);
    if (currentSet.size === 0) {
      trackingListeners.delete(channel);
    }
  };

  if (isRedisQuotaCoolingDown() || !parseRedisOptions()) {
    return { subscribed: false, unsubscribe };
  }

  try {
    if (!sharedSub || sharedSub.status === 'end' || sharedSub.status === 'close') {
      sharedSub = buildRedisClient('shared_subscriber', { forPubSub: true });
      sharedSubPatternActive = false;
      attachSharedSubscriberListeners(sharedSub);
    }

    if (!sharedSubPatternActive) {
      if (!sharedSubConnectPromise) {
        sharedSubConnectPromise = (async () => {
          if (!sharedSub) return false;
          const ok = await ensureRedisConnected(sharedSub);
          if (!ok || !sharedSub) return false;
          if (!sharedSubPatternActive) {
            await sharedSub.psubscribe(REDIS_KEYS.trackingPattern);
            sharedSubPatternActive = true;
          }
          return true;
        })().finally(() => {
          sharedSubConnectPromise = null;
        });
      }
      const ready = await sharedSubConnectPromise;
      return { subscribed: ready, unsubscribe };
    }

    return { subscribed: true, unsubscribe };
  } catch (err) {
    if (isRedisQuotaError(err)) {
      markRedisQuotaExceeded('shared_subscriber', err instanceof Error ? err.message : String(err));
    }
    return { subscribed: false, unsubscribe };
  }
}

export function getBullMQConnectionOptions(): {
  host: string;
  port: number;
  password?: string;
  username?: string;
  db?: number;
  tls?: RedisOptions['tls'];
  enableReadyCheck: boolean;
  maxRetriesPerRequest: null;
} {
  const parsedOpts = parseRedisOptions();
  if (!parsedOpts) {
    return {
      host: '127.0.0.1',
      port: 6379,
      enableReadyCheck: false,
      maxRetriesPerRequest: null,
    };
  }
  return {
    host: parsedOpts.host || '127.0.0.1',
    port: parsedOpts.port || 6379,
    ...(parsedOpts.username ? { username: parsedOpts.username } : {}),
    ...(parsedOpts.password ? { password: parsedOpts.password } : {}),
    db: parsedOpts.db ?? 0,
    ...(parsedOpts.tls ? { tls: parsedOpts.tls } : {}),
    enableReadyCheck: false,
    maxRetriesPerRequest: null,
  };
}

function waitForClientReady(client: Redis, timeoutMs = 5000): Promise<boolean> {
  if (client.status === 'ready') return Promise.resolve(true);
  if (client.status === 'end' || client.status === 'close') return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off('ready', onReady);
      client.off('error', onError);
      client.off('end', onEnd);
      client.off('close', onEnd);
      resolve(ok);
    };
    const onReady = () => finish(true);
    const onError = () => {
      if (client.status === 'end' || client.status === 'close') finish(false);
    };
    const onEnd = () => finish(false);
    const timer = setTimeout(() => finish(client.status === 'ready'), timeoutMs);

    client.once('ready', onReady);
    client.on('error', onError);
    client.once('end', onEnd);
    client.once('close', onEnd);
  });
}

const connectingPromises = new WeakMap<Redis, Promise<boolean>>();

export async function ensureRedisConnected(client: Redis): Promise<boolean> {
  if (!parseRedisOptions()) return false;
  if (isRedisQuotaCoolingDown()) return false;
  if (client.status === 'ready') return true;
  if (Date.now() < redisCooldownUntilMs) return false;

  const existing = connectingPromises.get(client);
  if (existing) return existing;

  const promise = (async (): Promise<boolean> => {
    if (client.status === 'wait') {
      const readyPromise = waitForClientReady(client, 5000);
      try {
        await client.connect();
        const ready = await readyPromise;
        if (ready) {
          redisCooldownUntilMs = 0;
          loggedRedisOfflineOnce = false;
        }
        return ready;
      } catch (err) {
        if (isRedisQuotaError(err)) {
          markRedisQuotaExceeded('connect', err instanceof Error ? err.message : String(err));
        } else {
          redisCooldownUntilMs = Date.now() + REDIS_RETRY_COOLDOWN_MS;
        }
        return false;
      }
    }

    if (
      client.status === 'connecting' ||
      client.status === 'connect' ||
      client.status === 'reconnecting'
    ) {
      const ready = await waitForClientReady(client, 5000);
      if (ready) {
        redisCooldownUntilMs = 0;
        loggedRedisOfflineOnce = false;
      }
      return ready;
    }

    if (client.status === 'end' || client.status === 'close') {
      // Allow callers holding the singleton to recover lazily when Redis reconnects
      if (client === sharedRedis) {
        sharedRedis = buildRedisClient('primary');
        return ensureRedisConnected(sharedRedis);
      }
      if (client === sharedPub) {
        sharedPub = buildRedisClient('publisher');
        return ensureRedisConnected(sharedPub);
      }
      if (client === sharedSub) {
        sharedSub = buildRedisClient('shared_subscriber', { forPubSub: true });
        sharedSubPatternActive = false;
        attachSharedSubscriberListeners(sharedSub);
        return ensureRedisConnected(sharedSub);
      }
    }
    return false;
  })().finally(() => {
    connectingPromises.delete(client);
  });

  connectingPromises.set(client, promise);
  return promise;
}

export async function getConnectedRedis(): Promise<Redis | null> {
  const ready = await ensureRedisConnected(getRedis());
  return ready ? getRedis() : null;
}

export async function inspectRedisPolicyAndMemory(): Promise<{
  evictionPolicy: string | null;
  bullmqSafe: boolean | null;
  usedMemoryHuman: string | null;
  maxMemoryHuman: string | null;
  connectedClients: number | null;
}> {
  const client = await getConnectedRedis();
  if (!client) {
    return {
      evictionPolicy: null,
      bullmqSafe: null,
      usedMemoryHuman: null,
      maxMemoryHuman: null,
      connectedClients: null,
    };
  }

  let evictionPolicy: string | null = null;
  let usedMemoryHuman: string | null = null;
  let maxMemoryHuman: string | null = null;
  let connectedClients: number | null = null;

  try {
    const cfg = (await client.config('GET', 'maxmemory-policy')) as string[] | null;
    if (Array.isArray(cfg) && cfg.length >= 2) {
      evictionPolicy = String(cfg[1]).trim();
    }
  } catch {
    // Managed Redis plans may disallow CONFIG; fall back to INFO memory below
  }

  try {
    const [infoMem, infoClients] = await Promise.all([
      client.info('memory'),
      client.info('clients'),
    ]);
    if (!evictionPolicy) {
      const m = infoMem.match(/^maxmemory_policy:([^\r\n]+)/m);
      if (m) evictionPolicy = m[1].trim();
    }
    const usedMatch = infoMem.match(/^used_memory_human:([^\r\n]+)/m);
    if (usedMatch) usedMemoryHuman = usedMatch[1].trim();
    const maxMatch = infoMem.match(/^maxmemory_human:([^\r\n]+)/m);
    if (maxMatch) maxMemoryHuman = maxMatch[1].trim();
    const connMatch = infoClients.match(/^connected_clients:(\d+)/m);
    if (connMatch) connectedClients = Number(connMatch[1]);
  } catch {
    // INFO may be restricted on some plans
  }

  return {
    evictionPolicy,
    bullmqSafe: evictionPolicy ? evictionPolicy === 'noeviction' : null,
    usedMemoryHuman,
    maxMemoryHuman,
    connectedClients,
  };
}

export async function verifyRedisCapabilities(): Promise<{
  provider: RedisProviderKind;
  scheme: 'redis' | 'rediss' | 'unknown';
  tls: boolean;
  evictionPolicy: string | null;
  bullmqSafe: boolean | null;
  usedMemoryHuman: string | null;
  maxMemoryHuman: string | null;
  connectedClients: number | null;
  luaOk: boolean;
  geoOk: boolean;
  pubsubOk: boolean;
  errors?: string[];
}> {
  const activeUrl = syncRuntimeRedisUrl();
  const inspection = validateRedisUrl(process.env.REDIS_URL);
  let provider: RedisProviderKind = inspection.provider;
  let scheme: 'redis' | 'rediss' | 'unknown' =
    inspection.protocol === 'rediss:'
      ? 'rediss'
      : inspection.protocol === 'redis:'
      ? 'redis'
      : 'unknown';
  let tls = inspection.tls;

  if (inspection.valid) {
    try {
      const parsed = new URL(activeUrl);
      scheme = parsed.protocol === 'rediss:' ? 'rediss' : parsed.protocol === 'redis:' ? 'redis' : 'unknown';
      tls = tls || scheme === 'rediss' || parsed.searchParams.get('tls') === 'true' || parsed.searchParams.get('ssl') === 'true';
      provider = detectRedisProvider(parsed.hostname);
    } catch {
      provider = 'invalid';
    }
  }

  const policy = await inspectRedisPolicyAndMemory();
  const client = await getConnectedRedis();

  let luaOk = false;
  let geoOk = false;
  let pubsubOk = false;
  const errors: string[] = [];

  if (client) {
    try {
      const evalRes = await client.eval('return "LUA_OK"', 0);
      luaOk = evalRes === 'LUA_OK';
    } catch (err) {
      luaOk = false;
      const msg = err instanceof Error ? err.message : String(err);
      if (isRedisQuotaError(err)) {
        markRedisQuotaExceeded('verify_lua', msg);
      }
      errors.push(`lua: ${redactRedisError(msg)}`);
    }

    const probeKey = 'diag:geo:probe';
    try {
      await client.geoadd(probeKey, 80.4365, 16.3067, 'probe-rider');
      const geoRes = (await client.call(
        'GEOSEARCH',
        probeKey,
        'FROMLONLAT',
        '80.4365',
        '16.3067',
        'BYRADIUS',
        '5',
        'km',
        'WITHDIST'
      )) as unknown[];
      geoOk = Array.isArray(geoRes) && geoRes.length > 0;
      await client.del(probeKey).catch(() => {});
    } catch (err) {
      geoOk = false;
      const msg = err instanceof Error ? err.message : String(err);
      if (isRedisQuotaError(err)) {
        markRedisQuotaExceeded('verify_geo', msg);
      }
      errors.push(`geo: ${redactRedisError(msg)}`);
    }

    try {
      let received = false;
      const probeOrderId = `diag-${Date.now()}`;
      const sub = await subscribeToOrderTracking(probeOrderId, (_ch, msg) => {
        if (msg.includes('diag_ping')) received = true;
      });
      if (sub.subscribed) {
        await publishTrackingEvent(probeOrderId, 'diag_ping', { ok: true });
        await new Promise((r) => setTimeout(r, 250));
        pubsubOk = received;
      } else {
        errors.push('pubsub: subscriber unavailable');
      }
      sub.unsubscribe();
    } catch (err) {
      pubsubOk = false;
      const msg = err instanceof Error ? err.message : String(err);
      if (isRedisQuotaError(err)) {
        markRedisQuotaExceeded('verify_pubsub', msg);
      }
      errors.push(`pubsub: ${redactRedisError(msg)}`);
    }
  }

  return {
    provider,
    scheme,
    tls,
    ...policy,
    luaOk,
    geoOk,
    pubsubOk,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

let lastWriteProbeOkAtMs = 0;
let lastWriteProbeError: string | null = null;
const WRITE_PROBE_CACHE_MS = 60_000;

export async function checkRedisHealth(): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  syncRuntimeRedisUrl();
  const inspection = validateRedisUrl(process.env.REDIS_URL);
  if (!inspection.valid) {
    return {
      ok: false,
      error: inspection.issue || 'REDIS_URL is invalid',
    };
  }
  if (isRedisQuotaCoolingDown()) {
    return {
      ok: false,
      error: 'Redis resource limit exceeded; running in degraded PostgreSQL fallback mode',
    };
  }
  const client = await getConnectedRedis();
  if (!client) {
    return {
      ok: false,
      error: isRedisQuotaCoolingDown()
        ? 'Redis resource limit exceeded; running in degraded PostgreSQL fallback mode'
        : 'Redis unreachable at REDIS_URL',
    };
  }
  const start = Date.now();
  try {
    const pong = await client.ping();
    if (pong !== 'PONG') {
      return { ok: false, latencyMs: Date.now() - start, error: 'Unexpected PING response from Redis' };
    }
    // Cached lightweight write probe catches quota-exhausted / read-only Redis servers that still reply PONG to PING
    const nowMs = Date.now();
    if (nowMs - lastWriteProbeOkAtMs > WRITE_PROBE_CACHE_MS) {
      try {
        await client.set('diag:health:probe', '1', 'EX', 15);
        lastWriteProbeOkAtMs = nowMs;
        lastWriteProbeError = null;
      } catch (probeErr) {
        const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        lastWriteProbeOkAtMs = 0;
        lastWriteProbeError = redactRedisError(msg);
        if (isRedisQuotaError(probeErr)) {
          markRedisQuotaExceeded('health_write_probe', msg);
          return {
            ok: false,
            latencyMs: Date.now() - start,
            error: 'Redis resource limit exceeded; running in degraded PostgreSQL fallback mode',
          };
        }
        return {
          ok: false,
          latencyMs: Date.now() - start,
          error: lastWriteProbeError || 'Redis write probe failed',
        };
      }
    } else if (lastWriteProbeError) {
      return { ok: false, latencyMs: Date.now() - start, error: lastWriteProbeError };
    }
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    if (isRedisQuotaError(err)) {
      markRedisQuotaExceeded('healthcheck', err instanceof Error ? err.message : String(err));
    }
    return {
      ok: false,
      error: err instanceof Error ? redactRedisError(err.message) : 'Redis ping failed',
    };
  }
}

export async function publishTrackingEvent(
  orderId: string,
  event: string,
  data: Record<string, unknown>
): Promise<void> {
  if (isRedisQuotaCoolingDown()) return;
  const ready = await ensureRedisConnected(getRedisPublisher());
  if (!ready) return;
  const pub = getRedisPublisher();
  try {
    const ts = new Date().toISOString();
    const pipe = pub.pipeline();
    pipe.publish(REDIS_KEYS.trackingChannel(orderId), JSON.stringify({ event, data, ts }));
    pipe.publish(
      REDIS_KEYS.adminEventsChannel,
      JSON.stringify({ event, order_id: orderId, data, ts })
    );
    const results = await pipe.exec();
    for (const [pipeErr] of results ?? []) {
      if (pipeErr && isRedisQuotaError(pipeErr)) {
        markRedisQuotaExceeded('publisher_pipeline', pipeErr.message);
        return;
      }
    }
  } catch (err) {
    if (isRedisQuotaError(err)) {
      markRedisQuotaExceeded('publisher', err instanceof Error ? err.message : String(err));
      return;
    }
    logger.warn('tracking_publish_failed', {
      orderId,
      event,
      error: err instanceof Error ? redactRedisError(err.message) : String(err),
    });
  }
}
