/**
 * Integration tests for the self-service password reset (Phase 6.20).
 *
 * Skipped automatically when no database is reachable (see `testing/db.ts`).
 * The flow is driven through the real routes with a recording fake mailer, so
 * the tests see exactly what a user sees: the request response, the e-mail
 * (with its reset link), and the login attempts before and after the reset.
 *
 * Covered per the approved plan: success and unknown-address answers, the
 * enumeration-safe identical responses, valid/expired/replayed tokens, weak
 * passwords, session revocation, login with the new password, all three roles,
 * rate limiting, SMTP failure, and missing SMTP configuration.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './app.js';
import { loadConfig, type AppConfig } from './config.js';
import { prisma } from './db.js';
import { hashVerificationToken } from './auth.js';
import { createUser } from './services/userService.js';
import { type Mailer } from './services/mailer.js';
import { canConnect, resetDatabase } from './testing/db.js';

const available = await canConnect();

const STRONG = 'a-long-enough-password';
const OTHER_STRONG = 'a-brand-new-password-2';

interface SentMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** A mailer fake that records what would be sent. */
function recordingMailer(overrides: Partial<Mailer> = {}): { mailer: Mailer; sent: SentMail[] } {
  const sent: SentMail[] = [];
  const mailer: Mailer = {
    enabled: true,
    async send(message) {
      sent.push(message);
      return true;
    },
    ...overrides,
  };
  return { mailer, sent };
}

/** Pull the raw token out of the reset link the fake mailer captured. */
function resetTokenFrom(mail: SentMail): string {
  const match = /#reset=([^"'\\\s]+)/.exec(mail.text + mail.html);
  if (!match) throw new Error('the captured e-mail carries no reset link');
  return decodeURIComponent(match[1]!);
}

describe.skipIf(!available)('password reset integration', () => {
  let app: FastifyInstance;
  let config: AppConfig;
  let mailHarness: ReturnType<typeof recordingMailer>;

  beforeAll(async () => {
    // Marker values only: the injected recording mailer means no real transport
    // is ever created or contacted – these two just mark mail as configured.
    config = loadConfig({
      NODE_ENV: 'test',
      COOKIE_SECURE: 'false',
      SMTP_URL: 'smtp://smtp.invalid.test:587',
      MAIL_FROM: 'noreply@example.com',
    });
    mailHarness = recordingMailer();
    app = await buildApp({ config, mailer: mailHarness.mailer });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    mailHarness.sent.length = 0;
  });

  const forgot = (email: string) =>
    app.inject({ method: 'POST', url: '/api/auth/forgot-password', payload: { email } });

  const reset = (token: string, password: string) =>
    app.inject({ method: 'POST', url: '/api/auth/reset-password', payload: { token, password } });

  const login = (username: string, password: string) =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });

  /** Write a reset row for a raw token the test already knows. */
  async function issueKnownResetToken(
    username: string,
    raw: string,
    expiresAt = new Date(Date.now() + 3_600_000),
  ): Promise<void> {
    const user = await prisma.user.findUniqueOrThrow({ where: { username } });
    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hashVerificationToken(raw), expiresAt },
    });
  }

  describe('forgot-password request', () => {
    it('issues a reset token and sends the reset e-mail for a known address', async () => {
      await createUser({
        username: 'maya',
        password: STRONG,
        email: 'maya@example.com',
        role: 'PLAYER',
        emailVerifiedAt: new Date(),
      });

      const response = await forgot('maya@example.com');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });

      const user = await prisma.user.findUniqueOrThrow({ where: { username: 'maya' } });
      const tokens = await prisma.passwordResetToken.findMany({ where: { userId: user.id } });
      expect(tokens).toHaveLength(1);
      // 64 hex characters – a SHA-256 digest, never the raw token.
      expect(tokens[0]!.tokenHash).toMatch(/^[0-9a-f]{64}$/);

      expect(mailHarness.sent).toHaveLength(1);
      const mail = mailHarness.sent[0]!;
      expect(mail.to).toBe('maya@example.com');
      expect(mail.subject).toContain('ZeroPeek');
      // The link points at the configured APP_BASE_URL only – no foreign host.
      expect(mail.text).toContain(`${config.appBaseUrl}/auth.html#reset=`);
    });

    it('answers an unknown address with the identical body and sends nothing', async () => {
      const response = await forgot('nobody@example.com');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(mailHarness.sent).toHaveLength(0);
      expect(await prisma.passwordResetToken.count()).toBe(0);
    });

    it('answers a known and an unknown address byte-identically (no enumeration)', async () => {
      await createUser({ username: 'maya', password: STRONG, email: 'maya@example.com' });
      const known = await forgot('maya@example.com');
      const unknown = await forgot('nobody@example.com');
      expect(unknown.statusCode).toBe(known.statusCode);
      expect(unknown.body).toBe(known.body);
    });

    it('re-issuing invalidates the previous token instead of stacking', async () => {
      await createUser({ username: 'maya', password: STRONG, email: 'maya@example.com' });
      const first = await forgot('maya@example.com');
      expect(first.statusCode).toBe(200);
      const second = await forgot('maya@example.com');
      expect(second.statusCode).toBe(200);

      const user = await prisma.user.findUniqueOrThrow({ where: { username: 'maya' } });
      expect(await prisma.passwordResetToken.count({ where: { userId: user.id } })).toBe(1);

      // The token from the first e-mail no longer works; the newest one does.
      const stale = reset(resetTokenFrom(mailHarness.sent[0]!), OTHER_STRONG);
      expect((await stale).statusCode).toBe(422);
      const fresh = await reset(resetTokenFrom(mailHarness.sent[1]!), OTHER_STRONG);
      expect(fresh.statusCode).toBe(200);
    });

    it('normalises the address before the lookup', async () => {
      await createUser({ username: 'maya', password: STRONG, email: 'maya@example.com' });
      const response = await forgot(' Maya@Example.com ');
      expect(response.statusCode).toBe(200);
      expect(mailHarness.sent).toHaveLength(1);
      expect(mailHarness.sent[0]!.to).toBe('maya@example.com');
    });

    it('sends nothing for a disabled account and creates no token', async () => {
      await createUser({ username: 'maya', password: STRONG, email: 'maya@example.com' });
      await prisma.user.update({ where: { username: 'maya' }, data: { disabled: true } });
      const response = await forgot('maya@example.com');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(mailHarness.sent).toHaveLength(0);
      expect(await prisma.passwordResetToken.count()).toBe(0);
    });
  });

  describe('reset-password', () => {
    beforeEach(async () => {
      await createUser({
        username: 'maya',
        password: STRONG,
        email: 'maya@example.com',
        role: 'PLAYER',
        emailVerifiedAt: new Date(),
      });
    });

    it('changes the password, deletes the token and lets the new one sign in', async () => {
      await forgot('maya@example.com');
      const token = resetTokenFrom(mailHarness.sent[0]!);

      const response = await reset(token, OTHER_STRONG);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });

      expect(await prisma.passwordResetToken.count()).toBe(0);

      const old = await login('maya', STRONG);
      expect(old.statusCode).toBe(401);
      const fresh = await login('maya', OTHER_STRONG);
      expect(fresh.statusCode).toBe(200);
    });

    it('rejects an expired token and clears it', async () => {
      await issueKnownResetToken('maya', 'expired-token', new Date(Date.now() - 1000));
      const response = await reset('expired-token', OTHER_STRONG);
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('invalid');
      expect(await prisma.passwordResetToken.count()).toBe(0);
    });

    it('rejects a replayed token', async () => {
      await issueKnownResetToken('maya', 'once-token');
      const first = await reset('once-token', OTHER_STRONG);
      expect(first.statusCode).toBe(200);
      const second = await reset('once-token', 'another-new-password-3');
      expect(second.statusCode).toBe(422);
    });

    it('rejects an unknown token', async () => {
      const response = await reset('not-a-real-token', OTHER_STRONG);
      expect(response.statusCode).toBe(422);
      // The password of the account is untouched.
      const stillWorks = await login('maya', STRONG);
      expect(stillWorks.statusCode).toBe(200);
    });

    it('rejects a weak password with a field issue and keeps the old one', async () => {
      await issueKnownResetToken('maya', 'good-token');
      const response = await reset('good-token', 'short');
      expect(response.statusCode).toBe(422);
      expect(response.json().error.issues.map((issue: { path: string }) => issue.path)).toContain(
        'password',
      );
      // The token was not consumed by the failed attempt.
      const good = await reset('good-token', OTHER_STRONG);
      expect(good.statusCode).toBe(200);
    });

    it('revokes every existing session of the user', async () => {
      const loginResponse = await login('maya', STRONG);
      expect(loginResponse.statusCode).toBe(200);
      const setCookie = loginResponse.headers['set-cookie'];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(';')[0]!;

      await issueKnownResetToken('maya', 'good-token');
      const resetResponse = await reset('good-token', OTHER_STRONG);
      expect(resetResponse.statusCode).toBe(200);

      // The session issued before the reset is gone.
      const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
      expect(me.statusCode).toBe(401);
      const maya = await prisma.user.findUniqueOrThrow({ where: { username: 'maya' } });
      expect(await prisma.session.count({ where: { userId: maya.id } })).toBe(0);
    });
  });

  describe('roles', () => {
    it('resets an ADMIN account and revokes the host session', async () => {
      await createUser({
        username: 'root',
        password: STRONG,
        role: 'ADMIN',
        email: 'root@example.com',
      });
      const loginResponse = await login('root', STRONG);
      const cookie = String(loginResponse.headers['set-cookie']).split(';')[0]!;

      await forgot('root@example.com');
      const token = resetTokenFrom(mailHarness.sent[0]!);
      const resetResponse = await reset(token, OTHER_STRONG);
      expect(resetResponse.statusCode).toBe(200);

      const adminUsers = await app.inject({
        method: 'GET',
        url: '/api/admin/users',
        headers: { cookie },
      });
      expect(adminUsers.statusCode).toBe(401);

      const fresh = await login('root', OTHER_STRONG);
      expect(fresh.statusCode).toBe(200);
    });

    it('resets a TRAINER account', async () => {
      await createUser({
        username: 'coach',
        password: STRONG,
        role: 'TRAINER',
        email: 'coach@example.com',
      });
      await forgot('coach@example.com');
      const token = resetTokenFrom(mailHarness.sent[0]!);
      const resetResponse = await reset(token, OTHER_STRONG);
      expect(resetResponse.statusCode).toBe(200);

      const loginResponse = await login('coach', OTHER_STRONG);
      expect(loginResponse.statusCode).toBe(200);
      expect(loginResponse.json().user.role).toBe('TRAINER');
    });

    it('resets a PLAYER account and keeps the player context on the new sign-in', async () => {
      await createUser({
        username: 'gamer',
        password: STRONG,
        role: 'PLAYER',
        email: 'gamer@example.com',
        emailVerifiedAt: new Date(),
      });
      await forgot('gamer@example.com');
      const token = resetTokenFrom(mailHarness.sent[0]!);
      const resetResponse = await reset(token, OTHER_STRONG);
      expect(resetResponse.statusCode).toBe(200);

      const loginResponse = await login('gamer', OTHER_STRONG);
      expect(loginResponse.statusCode).toBe(200);
      expect(loginResponse.json().user.role).toBe('PLAYER');
    });
  });

  describe('SMTP behaviour', () => {
    it('a failing mail transport never fails the request and still issues the token', async () => {
      const failing = await buildApp({
        config,
        mailer: recordingMailer({
          async send() {
            throw new Error('smtp relay unreachable');
          },
        }),
      });
      await failing.ready();

      await createUser({ username: 'maya', password: STRONG, email: 'maya@example.com' });
      const response = await failing.inject({
        method: 'POST',
        url: '/api/auth/forgot-password',
        payload: { email: 'maya@example.com' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });
      expect(await prisma.passwordResetToken.count()).toBe(1);
      await failing.close();
    });

    it('works without any SMTP configuration – no mail, but the token flow stays intact', async () => {
      // A config without SMTP keeps the whole flow alive: the request succeeds,
      // no mail goes out, and a reset token is still issued for the account.
      const harness = recordingMailer();
      const unconfigured = await buildApp({
        config: loadConfig({ NODE_ENV: 'test', COOKIE_SECURE: 'false' }),
        mailer: harness.mailer,
      });
      await unconfigured.ready();

      await createUser({ username: 'maya', password: STRONG, email: 'maya@example.com' });
      const response = await unconfigured.inject({
        method: 'POST',
        url: '/api/auth/forgot-password',
        payload: { email: 'maya@example.com' },
      });
      expect(response.statusCode).toBe(200);
      expect(harness.sent).toHaveLength(0);
      expect(await prisma.passwordResetToken.count()).toBe(1);

      // Without a captured mail there is no raw token to use, so seed one.
      await prisma.passwordResetToken.deleteMany({});
      await issueKnownResetToken('maya', 'seeded-token');
      const resetResponse = await unconfigured.inject({
        method: 'POST',
        url: '/api/auth/reset-password',
        payload: { token: 'seeded-token', password: OTHER_STRONG },
      });
      expect(resetResponse.statusCode).toBe(200);
      await unconfigured.close();
    });

    it('a missing e-mail argument is a bad request', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/forgot-password',
        payload: {},
      });
      expect(response.statusCode).toBe(400);
    });
  });
});

/**
 * Rate limits: the default test app disables per-route ceilings, so this suite
 * builds its own app with `AUTH_RATE_LIMITS=true` (same pattern as the
 * registration tests).
 */
describe.skipIf(!available)('password reset rate limits', () => {
  let limited: FastifyInstance;

  beforeAll(async () => {
    limited = await buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        COOKIE_SECURE: 'false',
        AUTH_RATE_LIMITS: 'true',
      }),
      mailer: recordingMailer().mailer,
    });
    await limited.ready();
  });

  afterAll(async () => {
    await limited.close();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  it('answers the forgot-password flood with 429 once the limit is reached', async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await limited.inject({
        method: 'POST',
        url: '/api/auth/forgot-password',
        payload: { email: 'nobody@example.com' },
      });
      statuses.push(response.statusCode);
    }
    // The approved ceiling is about 5/minute, so the tail of the flood is refused.
    expect(statuses).toContain(429);
    const firstLimited = statuses.indexOf(429);
    expect(firstLimited).toBeGreaterThanOrEqual(5);
  });
});
