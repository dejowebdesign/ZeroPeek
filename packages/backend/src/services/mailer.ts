/**
 * Outgoing mail (Phase 6.3; Brevo wiring and the shared design shell since
 * Phase 6.20).
 *
 * The transport is built from a single connection URL (`SMTP_URL`, derived by
 * `resolveSmtpUrl` from the discrete `SMTP_*` variables when no explicit URL is
 * set), so the same code works with any provider that speaks SMTP – including
 * Brevo, whose relay on port 587 is a STARTTLS relay. Credentials live only in
 * the environment; nothing here logs a password or a token. A `smtp://`
 * connection enforces STARTTLS (`requireTLS`) by default, so the credentials
 * can never silently go out in plaintext.
 *
 * When no mail is configured the sender is a no-op: registration (and a
 * password-reset request) still succeeds, and the caller decides whether to
 * surface the missing delivery.
 *
 * Every message shares one plain, client-friendly shell – the ZeroPeek wordmark
 * line, the content block, a large action link and a footer – so verification
 * and reset e-mails look like the same product without needing images or CSS
 * support from the recipient's client.
 */

import nodemailer, { type Transporter } from 'nodemailer';

import { type AppConfig, isMailConfigured } from '../config.js';

export interface Mailer {
  /** Whether a transport is configured and can actually send. */
  readonly enabled: boolean;
  /** Send one message. Returns whether it was handed to the transport. */
  send(message: { to: string; subject: string; text: string; html: string }): Promise<boolean>;
}

/** Escape a value for safe interpolation into the HTML part of an e-mail. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The `Name <address>` form Nodemailer expects, with the name quoted. */
function formatFrom(config: AppConfig): string {
  const name = config.mailFromName.trim();
  if (!name) return config.mailFrom;
  return `"${name.replace(/"/g, '')}" <${config.mailFrom}>`;
}

/**
 * The shared ZeroPeek e-mail layout (Phase 6.20). Inline styles only – most
 * mail clients strip <style> blocks – and deliberately no images, so the
 * message renders the same everywhere. `bodyHtml` must already be escaped where
 * it contains user data; the shell itself only adds static markup and the
 * escaped action link.
 */
function emailShell(
  title: string,
  bodyHtml: string,
  action: { label: string; url: string },
): string {
  return [
    '<div style="max-width:520px;margin:0 auto;padding:24px;font-family:system-ui,-apple-system,\'Segoe UI\',sans-serif;color:#111722;line-height:1.5;">',
    '<p style="margin:0 0 16px;font-size:12px;letter-spacing:0.14em;text-transform:uppercase;color:#5b6ee8;">ZeroPeek</p>',
    `<h1 style="margin:0 0 12px;font-size:20px;">${escapeHtml(title)}</h1>`,
    bodyHtml,
    `<p style="margin:24px 0;"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:10px 18px;background:#5b6ee8;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(action.label)}</a></p>`,
    '<p style="margin:24px 0 0;font-size:12px;color:#667085;">This message was sent because it was requested on ZeroPeek. If you did not request it, you can ignore it.</p>',
    '</div>',
  ].join('\n');
}

/** Whether a connection URL uses the implicit-TLS scheme (`smtps://`). */
export function isImplicitTlsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'smtps:';
  } catch {
    return false;
  }
}

/**
 * The Nodemailer options for a config, as its own function so a test can pin
 * the STARTTLS rule without a live transport: the URL stays the single source
 * of host/port/credentials, and `requireTLS` is forced on every non-`smtps://`
 * connection unless the config explicitly relaxed it.
 */
export function buildTransportOptions(config: Pick<AppConfig, 'smtpUrl' | 'smtpRequireTls'>): {
  url: string;
  requireTLS: boolean;
} {
  return {
    url: config.smtpUrl,
    requireTLS: config.smtpRequireTls && !isImplicitTlsUrl(config.smtpUrl),
  };
}

/**
 * Build the mailer for a config. Returns a disabled mailer when the resolved
 * SMTP URL or the sender is missing, or when the URL cannot be parsed.
 */
export function createMailer(config: AppConfig): Mailer {
  if (!isMailConfigured(config)) {
    return { enabled: false, send: async () => false };
  }

  let transport: Transporter;
  try {
    transport = nodemailer.createTransport(buildTransportOptions(config));
  } catch {
    return { enabled: false, send: async () => false };
  }

  return {
    enabled: true,
    async send(message) {
      await transport.sendMail({
        from: formatFrom(config),
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      return true;
    },
  };
}

/**
 * The verification e-mail. Kept as its own function so the wording lives in one
 * place and the link is never duplicated across call sites. The wording is the
 * Phase 6.3 one; since Phase 6.20 only the visual shell around it is shared.
 */
export function verificationEmail(input: {
  username: string;
  verifyUrl: string;
  ttlHours: number;
}): { subject: string; text: string; html: string } {
  const name = input.username;
  const url = input.verifyUrl;
  const hours = input.ttlHours;
  const subject = 'Confirm your ZeroPeek account';
  const text = [
    `Hi ${name},`,
    '',
    'welcome to ZeroPeek! Please confirm your e-mail address to activate your account:',
    '',
    url,
    '',
    `The link is valid for ${hours} hours and can be used once.`,
    'If you did not create an account, you can ignore this message.',
    '',
    '— ZeroPeek',
  ].join('\n');
  const html = emailShell(
    'Confirm your account',
    [
      `<p>Hi ${escapeHtml(name)},</p>`,
      '<p>welcome to ZeroPeek! Please confirm your e-mail address to activate your account.</p>',
      `<p style="margin:0;font-size:13px;word-break:break-all;">Or copy this link into your browser:<br>${escapeHtml(url)}</p>`,
      `<p style="margin:16px 0 0;font-size:13px;">The link is valid for ${hours} hours and can be used once.</p>`,
    ].join('\n'),
    { label: 'Confirm my account', url },
  );
  return { subject, text, html };
}

/**
 * The password-reset e-mail (Phase 6.20). Same shell as the verification
 * message, deliberately short-lived wording: the link works once and only for
 * `ttlMinutes` minutes. Like the verification link, the raw token appears only
 * here – never in a log.
 */
export function resetEmail(input: { username: string; resetUrl: string; ttlMinutes: number }): {
  subject: string;
  text: string;
  html: string;
} {
  const name = input.username;
  const url = input.resetUrl;
  const minutes = input.ttlMinutes;
  const subject = 'Reset your ZeroPeek password';
  const text = [
    `Hi ${name},`,
    '',
    'someone asked to reset the password of your ZeroPeek account. Choose a new password with this link:',
    '',
    url,
    '',
    `The link is valid for ${minutes} minutes and can be used once.`,
    'If you did not request a password reset, you can ignore this message – your password stays unchanged.',
    '',
    '— ZeroPeek',
  ].join('\n');
  const html = emailShell(
    'Reset your password',
    [
      `<p>Hi ${escapeHtml(name)},</p>`,
      '<p>someone asked to reset the password of your ZeroPeek account. Choose a new password with the button below.</p>',
      `<p style="margin:0;font-size:13px;word-break:break-all;">Or copy this link into your browser:<br>${escapeHtml(url)}</p>`,
      `<p style="margin:16px 0 0;font-size:13px;">The link is valid for ${minutes} minutes and can be used once.<br>`,
      'If you did not request a password reset, your password stays unchanged.</p>',
    ].join('\n'),
    { label: 'Choose a new password', url },
  );
  return { subject, text, html };
}
