import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';

const sendMail = vi.fn();
const createTransport = vi.fn(() => ({ sendMail }));
vi.mock('nodemailer', () => ({ default: { createTransport } }));
vi.mock('@react-email/render', () => ({ render: async () => '<p>hola</p>' }));

const email = { to: 'Owner@Example.com', subject: 'Asunto', react: React.createElement('p') };

async function load() {
  vi.resetModules();
  return import('./client');
}

beforeEach(() => {
  sendMail.mockReset().mockResolvedValue({ messageId: '<abc@ses>' });
  createTransport.mockClear();
  process.env.SMTP_HOST = 'email-smtp.sa-east-1.amazonaws.com';
  process.env.SMTP_PORT = '587';
  process.env.SMTP_USER = 'user';
  process.env.SMTP_PASS = 'pass';
  delete process.env.SMTP_SECURE;
  delete process.env.EMAIL_ONLY_TO;
});

describe('sendEmail', () => {
  it('sends through SMTP from Wapy with the reply-to and unsubscribe headers', async () => {
    const { sendEmail } = await load();
    expect(await sendEmail(email)).toEqual({ id: '<abc@ses>' });

    expect(createTransport).toHaveBeenCalledWith({
      host: 'email-smtp.sa-east-1.amazonaws.com',
      port: 587,
      secure: false,
      auth: { user: 'user', pass: 'pass' },
    });
    expect(sendMail).toHaveBeenCalledWith({
      from: 'Wapy <hola@wapy.com.ar>',
      to: 'Owner@Example.com',
      subject: 'Asunto',
      html: '<p>hola</p>',
      replyTo: 'hola@wapy.com.ar',
      headers: {
        'List-Unsubscribe': '<mailto:hola@wapy.com.ar>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
  });

  it('fails clearly when SMTP is not configured', async () => {
    delete process.env.SMTP_HOST;
    const { sendEmail } = await load();
    await expect(sendEmail(email)).rejects.toThrow('SMTP_HOST');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('with EMAIL_ONLY_TO, skips recipients that are not listed', async () => {
    process.env.EMAIL_ONLY_TO = 'me@example.com';
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { sendEmail } = await load();

    expect(await sendEmail(email)).toEqual({ id: null, skipped: true });
    expect(sendMail).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('Owner@Example.com'));
    info.mockRestore();
  });

  it('with EMAIL_ONLY_TO, sends to listed recipients (case-insensitive)', async () => {
    process.env.EMAIL_ONLY_TO = 'me@example.com, owner@example.com';
    const { sendEmail } = await load();
    expect(await sendEmail(email)).toEqual({ id: '<abc@ses>' });
    expect(sendMail).toHaveBeenCalledOnce();
  });
});
