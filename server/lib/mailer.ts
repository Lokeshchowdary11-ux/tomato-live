import nodemailer from 'nodemailer';
import { env } from '../config/env.ts';
import { logger } from './logger.ts';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isResendConfigured(): boolean {
  return env.RESEND_API_KEY.length > 0;
}

export function isSmtpConfigured(): boolean {
  return env.SMTP_HOST.length > 0 && env.SMTP_USER.length > 0 && env.SMTP_PASS.length > 0;
}

export function isEmailDeliveryConfigured(): boolean {
  return isResendConfigured() || isSmtpConfigured();
}

export interface SendResetCodeResult {
  sent: boolean;
  provider: 'resend' | 'smtp' | 'unconfigured';
}

function getResendFromAddress(): string {
  const from = env.MAIL_FROM;
  // Resend rejects .local placeholder domains and consumer domains; fallback cleanly to onboarding@resend.dev if .local
  if (/\.local\b/i.test(from)) {
    return 'Tomato Live <onboarding@resend.dev>';
  }
  return from;
}

async function sendViaResend(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<void> {
  const initialFrom = getResendFromAddress();
  const candidates =
    initialFrom === 'Tomato Live <onboarding@resend.dev>'
      ? [initialFrom]
      : [initialFrom, 'Tomato Live <onboarding@resend.dev>'];

  let lastStatus = 0;
  let lastErrorText = '';
  for (let i = 0; i < candidates.length; i++) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: candidates[i],
        to: [params.to],
        subject: params.subject,
        text: params.text,
        html: params.html,
      }),
    });

    if (response.ok) return;

    lastStatus = response.status;
    lastErrorText = await response.text().catch(() => '');
    if (lastStatus !== 403 && lastStatus !== 422) {
      break;
    }
  }

  throw new Error(`Resend HTTP ${lastStatus}: ${lastErrorText.slice(0, 200)}`);
}

function getSmtpFromAddress(): string {
  const from = env.MAIL_FROM;
  const emailOnlyRe = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
  if (
    (/onboarding@resend\.dev/i.test(from) || /\.local\b/i.test(from)) &&
    emailOnlyRe.test(env.SMTP_USER)
  ) {
    return `Tomato Live <${env.SMTP_USER}>`;
  }
  return from;
}

async function sendViaSmtp(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<void> {
  const useImplicitTls =
    env.SMTP_PORT === 465 ? true : env.SMTP_PORT === 587 ? false : env.SMTP_SECURE;

  const transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: useImplicitTls,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
    },
  });

  await transporter.sendMail({
    from: getSmtpFromAddress(),
    to: params.to,
    subject: params.subject,
    text: params.text,
    html: params.html,
  });
}

export async function sendPasswordResetCodeEmail(params: {
  to: string;
  name: string;
  code: string;
  expiresInMinutes: number;
}): Promise<SendResetCodeResult> {
  const safeName = escapeHtml(params.name || 'there');
  const safeCode = escapeHtml(params.code);
  const subject = 'Your Tomato Live password reset code';
  const text = [
    `Hi ${params.name || 'there'},`,
    '',
    `Your Tomato Live password reset verification code is: ${params.code}`,
    '',
    `This code expires in ${params.expiresInMinutes} minutes. If you did not request a password reset, you can safely ignore this email.`,
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #171717;">
      <h2 style="margin: 0 0 12px; font-size: 20px; color: #e23744;">Tomato Live</h2>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5;">Hi ${safeName},</p>
      <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5;">Use the 6-digit verification code below to reset your password:</p>
      <div style="margin: 0 0 20px; padding: 16px; border-radius: 10px; background: #fff1f2; border: 1px solid #fecdd3; text-align: center; font-size: 28px; font-weight: 700; letter-spacing: 6px; color: #be123c;">
        ${safeCode}
      </div>
      <p style="margin: 0 0 8px; font-size: 13px; color: #525252;">This code expires in ${params.expiresInMinutes} minutes.</p>
      <p style="margin: 0; font-size: 12px; color: #737373;">If you did not request a password reset, you can safely ignore this email.</p>
    </div>
  `.trim();

  const payload = { to: params.to, subject, text, html };

  // Prefer SMTP when configured (e.g., Gmail SMTP works for any recipient without domain DNS verification),
  // with automatic fallback to Resend (or Resend primary -> SMTP fallback).
  const providers: Array<'smtp' | 'resend'> = [];
  if (isSmtpConfigured()) providers.push('smtp');
  if (isResendConfigured()) providers.push('resend');

  if (providers.length === 0) {
    logger.warn('password_reset_email_unconfigured');
    return { sent: false, provider: 'unconfigured' };
  }

  let lastError: unknown = null;
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    try {
      if (provider === 'smtp') {
        await sendViaSmtp(payload);
      } else {
        await sendViaResend(payload);
      }
      logger.info('password_reset_email_sent', { provider });
      return { sent: true, provider };
    } catch (err) {
      lastError = err;
      const hasFallback = i < providers.length - 1;
      logger.warn('email_delivery_attempt_failed', {
        provider,
        hasFallback,
        detail: err instanceof Error ? err.message.slice(0, 200) : String(err),
      });
    }
  }

  logger.error('email_delivery_failed', {
    providers,
    detail: lastError instanceof Error ? lastError.message.slice(0, 200) : String(lastError),
  });
  throw new Error('Failed to send verification email');
}
