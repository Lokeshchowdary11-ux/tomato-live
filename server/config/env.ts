import 'dotenv/config';
import crypto from 'crypto';

// Ephemeral CSPRNG fallback strictly for local dev when JWT_SECRET is omitted from env.
// Production deployments must configure JWT_SECRET explicitly.
const runtimeJwtFallback = crypto.randomBytes(32).toString('hex');

function stripWrappingQuotesAndEnvPrefix(raw: string, varName: string): string {
  let s = raw.trim();
  // Strip accidental `export VAR=` or `VAR=` prefix when copied from a .env snippet
  const exportPrefix = new RegExp(`^export\\s+${varName}\\s*=\\s*`, 'i');
  const varPrefix = new RegExp(`^${varName}\\s*=\\s*`, 'i');
  s = s.replace(exportPrefix, '').replace(varPrefix, '').trim();
  // Strip accidental `redis-cli ... -u ` prefix when copied from Upstash console
  if (varName === 'REDIS_URL') {
    const cliMatch = s.match(/-u\s+(.+)$/i);
    if (cliMatch) s = cliMatch[1].trim();
  }
  // Strip literal or URL-encoded wrapping quotes
  s = s.replace(/^(?:["'`]|%22|%27)+/gi, '').replace(/(?:["'`]|%22|%27)+$/gi, '').trim();
  return s;
}

function normalizeRedisUrl(raw: string | undefined): string {
  if (!raw) return 'redis://localhost:6379';
  let s = stripWrappingQuotesAndEnvPrefix(raw, 'REDIS_URL');
  if (!s) return 'redis://localhost:6379';

  // If scheme was omitted (e.g. //default:token@host:6379), restore it
  if (s.startsWith('//')) {
    s = s.includes('.upstash.io') ? `rediss:${s}` : `redis:${s}`;
  } else if (!/^rediss?:\/\//i.test(s) && s.includes('@')) {
    s = s.includes('.upstash.io') ? `rediss://${s}` : `redis://${s}`;
  }

  // Upstash Redis requires TLS
  if (/^redis:\/\//i.test(s) && s.includes('.upstash.io')) {
    s = s.replace(/^redis:\/\//i, 'rediss://');
  }
  return s;
}

function normalizeDatabaseUrl(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = stripWrappingQuotesAndEnvPrefix(raw, 'DATABASE_URL');
  if (!cleaned) return '';

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') {
      const host = parsed.hostname.toLowerCase();
      if (!parsed.searchParams.has('connection_limit')) {
        parsed.searchParams.set('connection_limit', '50');
      }
      if (!parsed.searchParams.has('pool_timeout')) {
        parsed.searchParams.set('pool_timeout', '60');
      }
      if (host.includes('neon.tech')) {
        if (!parsed.searchParams.has('sslmode')) {
          parsed.searchParams.set('sslmode', 'require');
        }
        if (host.includes('-pooler.') && !parsed.searchParams.has('pgbouncer')) {
          parsed.searchParams.set('pgbouncer', 'true');
        }
        if (!parsed.searchParams.has('connect_timeout')) {
          parsed.searchParams.set('connect_timeout', '15');
        }
      }
      return parsed.toString();
    }
  } catch {
    // Return cleaned string so callers surface a clear error instead of crashing at import time
  }
  return cleaned;
}

export const env = {
  PORT: Number(process.env.PORT || 3000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  APP_URL: process.env.APP_URL || 'http://localhost:3000',
  DATABASE_URL: normalizeDatabaseUrl(process.env.DATABASE_URL),
  REDIS_URL: normalizeRedisUrl(process.env.REDIS_URL),
  JWT_SECRET: process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length > 0
    ? process.env.JWT_SECRET.trim()
    : runtimeJwtFallback,
  JWT_SECRET_CONFIGURED: Boolean(process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length > 0),
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '24h',
  PAYMENT_WEBHOOK_SECRET: process.env.PAYMENT_WEBHOOK_SECRET || '',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  ENABLE_EVAL_HOOKS: String(process.env.ENABLE_EVAL_HOOKS || 'false').toLowerCase() === 'true',
  DISPATCH_RADIUS_KM: Number(process.env.DISPATCH_RADIUS_KM || 5),
  MAX_DISPATCH_RADIUS_KM: Number(process.env.MAX_DISPATCH_RADIUS_KM || 15),
  OFFER_TIMEOUT_SECONDS: Number(process.env.OFFER_TIMEOUT_SECONDS || 30),
  RIDER_OFFLINE_SECONDS: Number(process.env.RIDER_OFFLINE_SECONDS || 60),
  DEFAULT_RIDER_CAPACITY: Number(process.env.DEFAULT_RIDER_CAPACITY || 2),
  AVERAGE_RIDER_SPEED_KMH: Number(process.env.AVERAGE_RIDER_SPEED_KMH || 25),
  WEBHOOK_TOLERANCE_SECONDS: Number(process.env.WEBHOOK_TOLERANCE_SECONDS || 300),
  CORS_ORIGIN: process.env.CORS_ORIGIN || '',
  ADMIN_BOOTSTRAP_KEY: process.env.ADMIN_BOOTSTRAP_KEY || '',
  RESEND_API_KEY: (process.env.RESEND_API_KEY || '').trim(),
  SMTP_HOST: (process.env.SMTP_HOST || '').trim(),
  SMTP_PORT: Number(process.env.SMTP_PORT || 587),
  SMTP_SECURE: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
  SMTP_USER: (process.env.SMTP_USER || '').trim(),
  SMTP_PASS: process.env.SMTP_PASS || '',
  MAIL_FROM: (process.env.MAIL_FROM || 'Tomato Live <no-reply@tomatolive.local>').trim(),
  RESET_CODE_TTL_MINUTES: Math.max(1, Math.min(60, Number(process.env.RESET_CODE_TTL_MINUTES || 10))),
} as const;
