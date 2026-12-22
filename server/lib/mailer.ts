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

  if (isResendConfigured()) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [params.to],
        subject,
        text,
        html,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      logger.error('email_delivery_failed', {
        provider: 'resend',
        status: response.status,
        detail: errorText.slice(0, 200),
      });
      throw new Error('Failed to send verification email via Resend');
    }

    logger.info('password_reset_email_sent', { provider: 'resend' });
    return { sent: true, provider: 'resend' };
  }

  if (isSmtpConfigured()) {
    const transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE || env.SMTP_PORT === 465,
      auth: {
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
      },
    });

    await transporter.sendMail({
      from: env.MAIL_FROM,
      to: params.to,
      subject,
      text,
      html,
    });

    logger.info('password_reset_email_sent', { provider: 'smtp' });
    return { sent: true, provider: 'smtp' };
  }

  logger.warn('password_reset_email_unconfigured');
  return { sent: false, provider: 'unconfigured' };
}
