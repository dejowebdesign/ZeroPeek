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

  it('greets, links and states the validity window in German', () => {
    expect(message.subject).toBe('Bestätige dein ZeroPeek-Konto');
    expect(message.text).toContain('Hallo Maya,');
    expect(message.text).toContain('willkommen bei ZeroPeek');
    expect(message.text).toContain(
      'Der Link ist 24 Stunden gültig und kann nur einmal verwendet werden.',
    );
    expect(message.text).toContain('https://quiz.example.com/auth.html#verify=abc123');
    expect(message.html).toContain('Bestätige dein Konto');
    expect(message.html).toContain('>E-Mail-Adresse bestätigen</a>');
    expect(message.html).toContain('Oder kopiere diesen Link in deinen Browser');
    expect(message.html).toContain('https://quiz.example.com/auth.html#verify=abc123');
  });

  it('interpolates a changed TTL and a custom username dynamically', () => {
    const other = verificationEmail({
      username: 'Jonas',
      verifyUrl: 'https://quiz.example.com/auth.html#verify=xyz',
      ttlHours: 12,
    });
    expect(other.text).toContain('Hallo Jonas,');
    expect(other.text).toContain('Der Link ist 12 Stunden gültig');
    expect(other.html).toContain('<p>Hallo Jonas,</p>');
  });

  it('leaves no English template fragments behind', () => {
    const blob = `${message.subject}\n${message.text}\n${message.html}`;
    for (const english of [
      'Confirm',
      'Hi Maya',
      'welcome to ZeroPeek',
      'used once',
      'valid for',
      'This message was sent',
    ]) {
      expect(blob).not.toContain(english);
    }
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

  it('greets, links and states the window and single use in German', () => {
    expect(message.subject).toBe('Setze dein ZeroPeek-Passwort zurück');
    expect(message.text).toContain('Hallo Maya,');
    expect(message.text).toContain(
      'jemand hat für dein ZeroPeek-Konto ein neues Passwort angefordert',
    );
    expect(message.text).toContain(
      'Der Link ist 60 Minuten gültig und kann nur einmal verwendet werden.',
    );
    expect(message.text).toContain('dein Passwort bleibt unverändert');
    expect(message.text).toContain('https://quiz.example.com/auth.html#reset=abc123');
    expect(message.html).toContain('Passwort zurücksetzen');
    expect(message.html).toContain('>Neues Passwort festlegen</a>');
    expect(message.html).toContain('Oder kopiere diesen Link in deinen Browser');
    expect(message.html).toContain('https://quiz.example.com/auth.html#reset=abc123');
  });

  it('interpolates a changed TTL and a custom username dynamically', () => {
    const other = resetEmail({
      username: 'Jonas',
      resetUrl: 'https://quiz.example.com/auth.html#reset=xyz',
      ttlMinutes: 15,
    });
    expect(other.text).toContain('Hallo Jonas,');
    expect(other.text).toContain('Der Link ist 15 Minuten gültig');
    expect(other.html).toContain('<p>Hallo Jonas,</p>');
  });

  it('leaves no English template fragments behind', () => {
    const blob = `${message.subject}\n${message.text}\n${message.html}`;
    for (const english of [
      'Reset your',
      'Hi Maya',
      'Choose a new',
      'used once',
      'valid for',
      'This message was sent',
    ]) {
      expect(blob).not.toContain(english);
    }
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
      expect(html).toContain(
        'Diese Nachricht wurde auf ZeroPeek angefordert. Falls du sie nicht angefordert hast, ignoriere sie einfach.',
      );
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
