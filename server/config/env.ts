import 'dotenv/config';
import crypto from 'crypto';

// Ephemeral CSPRNG fallback strictly for local dev when JWT_SECRET is omitted from env.
// Production deployments must configure JWT_SECRET explicitly.
const runtimeJwtFallback = crypto.randomBytes(32).toString('hex');

function stripOuterQuotes(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:["'`]|%22|%27)+/gi, '')
    .replace(/(?:["'`]|%22|%27)+$/gi, '')
    .trim();
}

function stripWrappingQuotesAndEnvPrefix(raw: string, varName: string): string {
  let s = stripOuterQuotes(raw);
  // Strip accidental `export VAR=` or `VAR=` prefix when copied from a .env snippet (even inside quotes)
  const exportPrefix = new RegExp(`^export\\s+${varName}\\s*=\\s*`, 'i');
  const varPrefix = new RegExp(`^${varName}\\s*=\\s*`, 'i');
  s = s.replace(exportPrefix, '').replace(varPrefix, '').trim();
  // Strip accidental `redis-cli ... -u ` prefix when copied from provider console
  if (varName === 'REDIS_URL') {
    const cliMatch = s.match(/redis-cli\b.*?\s-u\s+(.+)$/i);
    if (cliMatch) s = cliMatch[1].trim();
    s = s.replace(/;+\s*$/, '').trim();
  }
  s = stripOuterQuotes(s);
  if (varName === 'REDIS_URL') {
    s = s.replace(/;+\s*$/, '').trim();
  }
  return s;
}

export type RedisProviderKind = 'redis-cloud' | 'upstash' | 'localhost' | 'custom' | 'invalid';

export interface RedisUrlInspection {
  configured: boolean;
  valid: boolean;
  protocol: 'redis:' | 'rediss:' | 'unknown';
  tls: boolean;
  provider: RedisProviderKind;
  issue?: string;
}

export function normalizeRedisUrl(raw: string | undefined): string {
  if (!raw) return 'redis://localhost:6379';
  let s = stripWrappingQuotesAndEnvPrefix(raw, 'REDIS_URL');
  if (!s) return 'redis://localhost:6379';

  const forceTlsScheme = String(process.env.REDIS_TLS || 'false').toLowerCase() === 'true';
  const defaultScheme = forceTlsScheme ? 'rediss' : 'redis';

  // Restore missing scheme (e.g. //default:pass@host:port or user:pass@host:port or host:port)
  if (s.startsWith('//')) {
    s = `${defaultScheme}:${s}`;
  } else if (!/^rediss?:\/\//i.test(s)) {
    s = `${defaultScheme}://${s}`;
  } else if (forceTlsScheme && /^redis:\/\//i.test(s)) {
    s = s.replace(/^redis:\/\//i, 'rediss://');
  }

  return s;
}

export function getRuntimeRedisUrl(): string {
  return normalizeRedisUrl(process.env.REDIS_URL);
}

export function detectRedisProvider(hostname: string): Exclude<RedisProviderKind, 'invalid'> {
  const host = hostname.toLowerCase();
  if (
    host.includes('redislabs.com') ||
    host.includes('redis-cloud.com') ||
    host.includes('redis.com') ||
    host.includes('redis.cloud') ||
    host.includes('redis.io')
  ) {
    return 'redis-cloud';
  }
  if (host.endsWith('.upstash.io')) {
    return 'upstash';
  }
  if (host === 'localhost' || host === '127.0.0.1' || host === 'redis') {
    return 'localhost';
  }
  return 'custom';
}

export function validateRedisUrl(raw: string | undefined): RedisUrlInspection {
  const configured = Boolean(raw && raw.trim().length > 0);
  const normalized = normalizeRedisUrl(raw);
  const forceTls = String(process.env.REDIS_TLS || 'false').toLowerCase() === 'true';

  if (/\s/.test(normalized)) {
    return {
      configured,
      valid: false,
      protocol: 'unknown',
      tls: forceTls,
      provider: 'invalid',
      issue: 'REDIS_URL contains unexpected whitespace after normalization',
    };
  }

  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      return {
        configured,
        valid: false,
        protocol: 'unknown',
        tls: forceTls,
        provider: 'invalid',
        issue: 'REDIS_URL must use redis:// or rediss:// protocol',
      };
    }
    if (!parsed.hostname || /^redis_url=/i.test(parsed.hostname)) {
      return {
        configured,
        valid: false,
        protocol: parsed.protocol,
        tls: forceTls || parsed.protocol === 'rediss:',
        provider: 'invalid',
        issue: 'REDIS_URL is missing a valid hostname',
      };
    }
    if (parsed.port) {
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return {
          configured,
          valid: false,
          protocol: parsed.protocol,
          tls: forceTls || parsed.protocol === 'rediss:',
          provider: 'invalid',
          issue: 'REDIS_URL port must be between 1 and 65535',
        };
      }
    }
    const tls =
      forceTls ||
      parsed.protocol === 'rediss:' ||
      parsed.searchParams.get('tls') === 'true' ||
      parsed.searchParams.get('ssl') === 'true';

    return {
      configured,
      valid: true,
      protocol: parsed.protocol,
      tls,
      provider: detectRedisProvider(parsed.hostname),
    };
  } catch {
    return {
      configured,
      valid: false,
      protocol: 'unknown',
      tls: forceTls,
      provider: 'invalid',
      issue: 'REDIS_URL is not a valid connection URI',
    };
  }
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
        parsed.searchParams.set('connection_limit', '60');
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

function normalizeMailFrom(raw: string | undefined, fallbackEmail?: string): string {
  const cleaned = raw ? stripWrappingQuotesAndEnvPrefix(raw, 'MAIL_FROM') : '';
  const emailOnlyRe = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
  const namedEmailRe = /^([^<>]+?)\s*<\s*([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)\s*>$/;

  if (cleaned) {
    if (emailOnlyRe.test(cleaned)) {
      return cleaned;
    }
    const named = cleaned.match(namedEmailRe);
    if (named) {
      const display = named[1].replace(/^["']+|["']+$/g, '').trim();
      const addr = named[2].trim();
      return display ? `${display} <${addr}>` : addr;
    }
  }

  const fb = fallbackEmail && emailOnlyRe.test(fallbackEmail) ? fallbackEmail : '';
  if (fb) {
    return `Tomato Live <${fb}>`;
  }
  return 'Tomato Live <onboarding@resend.dev>';
}

const cleanedSmtpUser = stripWrappingQuotesAndEnvPrefix(process.env.SMTP_USER || '', 'SMTP_USER');

const cleanedSmtpHost = stripWrappingQuotesAndEnvPrefix(process.env.SMTP_HOST || '', 'SMTP_HOST');
const cleanedSmtpPassRaw = stripWrappingQuotesAndEnvPrefix(process.env.SMTP_PASS || '', 'SMTP_PASS');
const cleanedSmtpPass = /gmail\.com$/i.test(cleanedSmtpHost)
  ? cleanedSmtpPassRaw.replace(/\s+/g, '')
  : cleanedSmtpPassRaw;

export const env = {
  PORT: Number(process.env.PORT || 3000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  APP_URL: process.env.APP_URL || 'http://localhost:3000',
  DATABASE_URL: normalizeDatabaseUrl(process.env.DATABASE_URL),
  REDIS_URL: normalizeRedisUrl(process.env.REDIS_URL),
  REDIS_TLS: String(process.env.REDIS_TLS || 'false').toLowerCase() === 'true',
  REDIS_TLS_REJECT_UNAUTHORIZED:
    String(process.env.REDIS_TLS_REJECT_UNAUTHORIZED || 'true').toLowerCase() !== 'false',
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
  RESEND_API_KEY: stripWrappingQuotesAndEnvPrefix(process.env.RESEND_API_KEY || '', 'RESEND_API_KEY'),
  SMTP_HOST: cleanedSmtpHost,
  SMTP_PORT: Number(process.env.SMTP_PORT || 587),
  SMTP_SECURE: String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true',
  SMTP_USER: cleanedSmtpUser,
  SMTP_PASS: cleanedSmtpPass,
  MAIL_FROM: normalizeMailFrom(process.env.MAIL_FROM, cleanedSmtpUser),
  RESET_CODE_TTL_MINUTES: Math.max(1, Math.min(60, Number(process.env.RESET_CODE_TTL_MINUTES || 10))),
} as const;
