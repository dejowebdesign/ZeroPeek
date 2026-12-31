/**
 * Mailer unit tests (Phase 6.3).
 *
 * These never open a network connection: they only cover the decisions the
 * mailer makes before a transport is used – whether it is enabled, and how the
 * confirmation e-mail is built. The disabled path is the important one: with no
 * SMTP configuration, sending must be a harmless no-op so registration still
 * works.
 */

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../config.js';
import { buildTransportOptions, createMailer, resetEmail, verificationEmail } from './mailer.js';

describe('createMailer', () => {
  it('is disabled when no SMTP URL or sender is configured', () => {
    const mailer = createMailer(loadConfig({}));
    expect(mailer.enabled).toBe(false);
  });

  it('reports failure instead of throwing when disabled', async () => {
    const mailer = createMailer(loadConfig({}));
    await expect(
      mailer.send({ to: 'a@b.c', subject: 's', text: 't', html: '<p>t</p>' }),
    ).resolves.toBe(false);
  });

  it('is disabled when only the sender is missing', () => {
    const mailer = createMailer(loadConfig({ SMTP_URL: 'smtps://user:key@smtp.example.com:465' }));
    expect(mailer.enabled).toBe(false);
  });

  it('is enabled once a URL and a sender are both present', () => {
    const mailer = createMailer(
      loadConfig({
        SMTP_URL: 'smtps://user:key@smtp.example.com:465',
        MAIL_FROM: 'no-reply@example.com',
      }),
    );
    expect(mailer.enabled).toBe(true);
  });
});

describe('verificationEmail', () => {
  const message = verificationEmail({
    username: 'Maya',
    verifyUrl: 'https://quiz.example.com/auth.html#verify=abc123',
    ttlHours: 24,
  });

  it('names the recipient, the link and the validity window', () => {
    expect(message.subject).toContain('ZeroPeek');
    expect(message.text).toContain('https://quiz.example.com/auth.html#verify=abc123');
    expect(message.text).toContain('24 hours');
    expect(message.html).toContain('https://quiz.example.com/auth.html#verify=abc123');
  });

  it('escapes a display name so it cannot inject markup', () => {
    const hostile = verificationEmail({
      username: '<script>alert(1)</script>',
      verifyUrl: 'https://quiz.example.com/x',
      ttlHours: 1,
    });
    expect(hostile.html).not.toContain('<script>');
    expect(hostile.html).toContain('&lt;script&gt;');
  });
});

describe('resetEmail (Phase 6.20)', () => {
  const message = resetEmail({
    username: 'Maya',
    resetUrl: 'https://quiz.example.com/auth.html#reset=abc123',
    ttlMinutes: 60,
  });

  it('names the recipient, the link, the window and the single use', () => {
    expect(message.subject).toContain('ZeroPeek');
    expect(message.text).toContain('https://quiz.example.com/auth.html#reset=abc123');
    expect(message.text).toContain('60 minutes');
    expect(message.text).toContain('used once');
    expect(message.html).toContain('https://quiz.example.com/auth.html#reset=abc123');
  });

  it('escapes a display name so it cannot inject markup', () => {
    const hostile = resetEmail({
      username: '<script>alert(1)</script>',
      resetUrl: 'https://quiz.example.com/x',
      ttlMinutes: 60,
    });
    expect(hostile.html).not.toContain('<script>');
    expect(hostile.html).toContain('&lt;script&gt;');
  });

  it('shares the ZeroPeek shell with the verification e-mail', () => {
    const verification = verificationEmail({
      username: 'Maya',
      verifyUrl: 'https://quiz.example.com/auth.html#verify=abc123',
      ttlHours: 24,
    });
    // The shell markers are identical in both messages – one product look.
    for (const html of [verification.html, message.html]) {
      expect(html).toContain('ZeroPeek');
      expect(html).toContain('letter-spacing:0.14em');
    }
  });
});

describe('buildTransportOptions (Phase 6.20)', () => {
  it('enforces STARTTLS on a plain smtp:// connection', () => {
    const options = buildTransportOptions({
      smtpUrl: 'smtp://u:***@smtp-relay.brevo.com:587',
      smtpRequireTls: true,
    });
    expect(options.requireTLS).toBe(true);
  });

  it('does not double-encrypt an smtps:// connection', () => {
    const options = buildTransportOptions({
      smtpUrl: 'smtps://u:***@smtp.example.com:465',
      smtpRequireTls: true,
    });
    expect(options.requireTLS).toBe(false);
  });

  it('drops requireTLS only when the config explicitly relaxed it', () => {
    const options = buildTransportOptions({
      smtpUrl: 'smtp://u:***@localhost:25',
      smtpRequireTls: false,
    });
    expect(options.requireTLS).toBe(false);
  });
});
