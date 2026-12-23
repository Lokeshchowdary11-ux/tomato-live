import Redis, { type RedisOptions } from 'ioredis';
import { env } from '../config/env.ts';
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
let redisCooldownUntilMs = 0;
let loggedRedisOfflineOnce = false;
const REDIS_RETRY_COOLDOWN_MS = 30000;

function redactRedisError(message: string): string {
  return message
    .replace(/((?:rediss?:)?\/\/[^:\s/]*:)[^@\s]+(@)/gi, '$1[REDACTED]$2')
    .replace(/%22/gi, '"');
}

function isConnRefused(err: Error): boolean {
  const code = (err as { code?: string }).code;
  return code === 'ECONNREFUSED' || err.message.includes('ECONNREFUSED') || code === 'ENOENT';
}

function parseRedisOptions(): RedisOptions | null {
  try {
    const parsed = new URL(env.REDIS_URL);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      return null;
    }
    const useTls =
      parsed.protocol === 'rediss:' || parsed.hostname.toLowerCase().endsWith('.upstash.io');
    const dbPath = parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0;

    return {
      host: parsed.hostname,
      port: Number(parsed.port || 6379),
      ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
      db: Number.isFinite(dbPath) ? dbPath : 0,
      ...(useTls ? { tls: { servername: parsed.hostname } } : {}),
    };
  } catch {
    return null;
  }
}

function buildRedisClient(name: string): Redis {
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
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 4000,
    retryStrategy: () => null,
  });
  client.on('error', (err) => {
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
  if (!sharedRedis) {
    sharedRedis = buildRedisClient('primary');
  }
  return sharedRedis;
}

export function getRedisPublisher(): Redis {
  if (!sharedPub) {
    sharedPub = buildRedisClient('publisher');
  }
  return sharedPub;
}

export function createRedisSubscriber(): Redis {
  const parsedOpts = parseRedisOptions();
  const sub = new Redis({
    ...(parsedOpts ?? { host: '127.0.0.1', port: 6379 }),
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 4000,
    retryStrategy: () => null,
  });
  sub.on('error', (err) => {
    if (!isConnRefused(err)) {
      logger.debug('redis_client_error', {
        client: 'subscriber',
        message: redactRedisError(err.message),
      });
    }
  });
  return sub;
}

export function getBullMQConnectionOptions(): {
  host: string;
  port: number;
  password?: string;
  username?: string;
  db?: number;
  tls?: { servername?: string };
  maxRetriesPerRequest: null;
} {
  const parsedOpts = parseRedisOptions();
  if (!parsedOpts) {
    return {
      host: '127.0.0.1',
      port: 6379,
      maxRetriesPerRequest: null,
    };
  }
  return {
    host: parsedOpts.host || '127.0.0.1',
    port: parsedOpts.port || 6379,
    ...(parsedOpts.username ? { username: parsedOpts.username } : {}),
    ...(parsedOpts.password ? { password: parsedOpts.password } : {}),
    db: parsedOpts.db ?? 0,
    ...(parsedOpts.tls ? { tls: { servername: parsedOpts.host } } : {}),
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
      // Allow brief retry window only if still connecting; otherwise resolve false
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

export async function ensureRedisConnected(client: Redis): Promise<boolean> {
  if (!parseRedisOptions()) return false;
  if (client.status === 'ready') return true;
  if (Date.now() < redisCooldownUntilMs) return false;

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
    } catch {
      redisCooldownUntilMs = Date.now() + REDIS_RETRY_COOLDOWN_MS;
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
    // Allow callers holding the singleton to recover lazily when Redis starts later
    if (client === sharedRedis) {
      sharedRedis = buildRedisClient('primary');
      return ensureRedisConnected(sharedRedis);
    }
    if (client === sharedPub) {
      sharedPub = buildRedisClient('publisher');
      return ensureRedisConnected(sharedPub);
    }
  }
  return false;
}

export async function checkRedisHealth(): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  const client = getRedis();
  const ready = await ensureRedisConnected(client);
  if (!ready) {
    return { ok: false, error: 'Redis unreachable at REDIS_URL' };
  }
  const start = Date.now();
  try {
    const pong = await client.ping();
    return { ok: pong === 'PONG', latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Redis ping failed',
    };
  }
}

export async function publishTrackingEvent(
  orderId: string,
  event: string,
  data: Record<string, unknown>
): Promise<void> {
  const pub = getRedisPublisher();
  const ready = await ensureRedisConnected(pub);
  if (!ready) return;
  try {
    const ts = new Date().toISOString();
    const pipe = pub.pipeline();
    pipe.publish(REDIS_KEYS.trackingChannel(orderId), JSON.stringify({ event, data, ts }));
    pipe.publish(
      REDIS_KEYS.adminEventsChannel,
      JSON.stringify({ event, order_id: orderId, data, ts })
    );
    await pipe.exec();
  } catch (err) {
    logger.warn('tracking_publish_failed', {
      orderId,
      event,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
