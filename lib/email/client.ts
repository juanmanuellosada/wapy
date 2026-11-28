import { render } from '@react-email/render';
import nodemailer, { type Transporter } from 'nodemailer';
import * as React from 'react';

/**
 * Email goes out through SMTP (Amazon SES in production).
 *
 * SMTP_SECURE=true uses TLS from the start (port 465); otherwise the
 * connection upgrades with STARTTLS (port 587).
 *
 * EMAIL_ONLY_TO (comma-separated) restricts delivery to those addresses and
 * only logs the rest. Copies of production (the VPS temporary subdomain) set
 * it so crons and auth flows never email real customers.
 */
let _mailer: Transporter | null = null;

function getMailer(): Transporter {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_SECURE } = process.env;
  if (!SMTP_HOST) throw new Error('Email is not configured: missing env var SMTP_HOST');
  if (!_mailer) {
    const secure = SMTP_SECURE === 'true';
    _mailer = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT ? Number(SMTP_PORT) : secure ? 465 : 587,
      secure,
      ...(SMTP_USER ? { auth: { user: SMTP_USER, pass: SMTP_PASS ?? '' } } : {}),
    });
  }
  return _mailer;
}

function isAllowedRecipient(to: string): boolean {
  const only = process.env.EMAIL_ONLY_TO;
  if (!only) return true;
  const allowed = only.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean);
  return allowed.includes(to.trim().toLowerCase());
}

const FROM = 'Wapy <hola@wapy.com.ar>';

interface SendEmailOptions {
  to: string;
  subject: string;
  react: React.ReactElement;
  replyTo?: string;
  headers?: Record<string, string>;
}

export async function sendEmail({ to, subject, react, replyTo, headers }: SendEmailOptions) {
  const mailer = getMailer();
  if (!isAllowedRecipient(to)) {
    console.info(`[email] skipped (EMAIL_ONLY_TO) to=${to} subject=${subject}`);
    return { id: null, skipped: true as const };
  }

  const html = await render(react);
  const info = await mailer.sendMail({
    from: FROM,
    to,
    subject,
    html,
    replyTo: replyTo ?? 'hola@wapy.com.ar',
    headers: {
      'List-Unsubscribe': '<mailto:hola@wapy.com.ar>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      ...headers,
    },
  });
  return { id: info.messageId };
}
