/**
 * Integration tests for the per-account interface language (Phase 6.16) against
 * a real PostgreSQL. Skipped automatically when no database is reachable.
 *
 * The routes under test are `PUT /api/profile/language` (player session) and
 * `PUT /api/host/language` (host session). The rules the phase makes binding:
 *
 *   1. Default — a new account is German, and a row written before the column
 *      existed reads as German too (the column default, no backfill).
 *   2. Authorisation — each route writes **only** the caller's own account; the
 *      id comes from the session, never from the body, and the other session
 *      type is refused.
 *   3. Validation — anything but `de`/`en` is rejected and nothing is written.
 *   4. Separation — a host choosing English in the same browser must not change
 *      a player account's language, and vice versa.
 *   5. Session — the chosen language is delivered with `/me`, so a surface can
 *      render before any extra request.
 */

import 'dotenv/config';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { prisma } from './db.js';
import { createUser } from './services/userService.js';
import { canConnect, resetDatabase } from './testing/db.js';

const available = await canConnect();

describe.skipIf(!available)('account language integration', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ config: loadConfig({ NODE_ENV: 'test', COOKIE_SECURE: 'false' }) });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  interface Session {
    cookie: string;
    csrf: string;
    id: string;
  }

  /** Sign an account in through the endpoint matching its role. */
  async function signIn(
    username: string,
    role: 'PLAYER' | 'ADMIN' | 'TRAINER' = 'PLAYER',
  ): Promise<Session> {
    const user = await createUser({ username, password: 'correct-horse-battery', role });
    const login = await app.inject({
      method: 'POST',
      url: role === 'PLAYER' ? '/api/player-auth/login' : '/api/auth/login',
      payload: { username, password: 'correct-horse-battery' },
    });
    expect(login.statusCode).toBe(200);
    const setCookie = login.headers['set-cookie'];
    return {
      cookie: (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(';')[0]!,
      csrf: login.json().csrfToken,
      id: user.id,
    };
  }

  const me = (session: Session, url = '/api/auth/me') =>
    app.inject({ method: 'GET', url, headers: { cookie: session.cookie } });

  async function storedLanguage(id: string): Promise<string | undefined> {
    const row = await prisma.user.findUnique({ where: { id }, select: { language: true } });
    return row?.language;
  }

  describe('a new account', () => {
    it('starts in German', async () => {
      const session = await signIn(`maya-${Date.now()}`);
      expect(await storedLanguage(session.id)).toBe('de');
    });

    it('reports its language through /me, so no surface needs a second request', async () => {
      const session = await signIn(`maya-${Date.now()}`, 'TRAINER');
      const view = await me(session);
      expect(view.json().user.language).toBe('de');
    });
  });

  describe('PUT /api/profile/language', () => {
    it('stores English for the signed-in player', async () => {
      const player = await signIn(`maya-${Date.now()}`);

      const response = await app.inject({
        method: 'PUT',
        url: '/api/profile/language',
        headers: { cookie: player.cookie, 'x-csrf-token': player.csrf },
        payload: { language: 'en' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().language).toBe('en');
      expect(await storedLanguage(player.id)).toBe('en');
    });

    it('reads the new value back through the player session', async () => {
      const player = await signIn(`maya-${Date.now()}`);
      await app.inject({
        method: 'PUT',
        url: '/api/profile/language',
        headers: { cookie: player.cookie, 'x-csrf-token': player.csrf },
        payload: { language: 'en' },
      });

      const again = await me(player, '/api/player-auth/me');
      expect(again.json().user.language).toBe('en');
    });

    it('rejects an unsupported value and leaves the stored one untouched', async () => {
      const player = await signIn(`maya-${Date.now()}`);

      for (const language of ['fr', 'EN', 'de-DE', '', 42, null]) {
        const response = await app.inject({
          method: 'PUT',
          url: '/api/profile/language',
          headers: { cookie: player.cookie, 'x-csrf-token': player.csrf },
          payload: { language },
        });
        expect(response.statusCode, `language ${String(language)}`).toBe(400);
      }
      expect(await storedLanguage(player.id)).toBe('de');
    });

    it('requires a CSRF token', async () => {
      const player = await signIn(`maya-${Date.now()}`);
      const response = await app.inject({
        method: 'PUT',
        url: '/api/profile/language',
        headers: { cookie: player.cookie },
        payload: { language: 'en' },
      });
      expect(response.statusCode).toBe(403);
      expect(await storedLanguage(player.id)).toBe('de');
    });

    it('refuses a host session', async () => {
      const host = await signIn(`coach-${Date.now()}`, 'TRAINER');
      const response = await app.inject({
        method: 'PUT',
        url: '/api/profile/language',
        headers: { cookie: host.cookie, 'x-csrf-token': host.csrf },
        payload: { language: 'en' },
      });
      expect(response.statusCode).toBe(401);
      expect(await storedLanguage(host.id)).toBe('de');
    });
  });

  describe('PUT /api/host/language', () => {
    it('stores English for the signed-in staff account', async () => {
      const host = await signIn(`coach-${Date.now()}`, 'TRAINER');

      const response = await app.inject({
        method: 'PUT',
        url: '/api/host/language',
        headers: { cookie: host.cookie, 'x-csrf-token': host.csrf },
        payload: { language: 'en' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().language).toBe('en');
      expect(await storedLanguage(host.id)).toBe('en');
    });

    it('works for an administrator too, without touching anyone else', async () => {
      const admin = await signIn(`admin-${Date.now()}`, 'ADMIN');
      const other = await signIn(`other-${Date.now()}`, 'TRAINER');

      const response = await app.inject({
        method: 'PUT',
        url: '/api/host/language',
        headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf },
        payload: { language: 'en' },
      });

      expect(response.statusCode).toBe(200);
      expect(await storedLanguage(admin.id)).toBe('en');
      expect(await storedLanguage(other.id)).toBe('de');
    });

    it("ignores an id in the body — only the caller's account changes", async () => {
      const host = await signIn(`coach-${Date.now()}`, 'TRAINER');
      const victim = await signIn(`victim-${Date.now()}`, 'PLAYER');

      const response = await app.inject({
        method: 'PUT',
        url: '/api/host/language',
        headers: { cookie: host.cookie, 'x-csrf-token': host.csrf },
        payload: { language: 'en', id: victim.id, userId: victim.id },
      });

      expect(response.statusCode).toBe(200);
      expect(await storedLanguage(host.id)).toBe('en');
      expect(await storedLanguage(victim.id)).toBe('de');
    });

    it('rejects an unsupported value', async () => {
      const host = await signIn(`coach-${Date.now()}`, 'TRAINER');
      const response = await app.inject({
        method: 'PUT',
        url: '/api/host/language',
        headers: { cookie: host.cookie, 'x-csrf-token': host.csrf },
        payload: { language: 'klingon' },
      });
      expect(response.statusCode).toBe(400);
      expect(await storedLanguage(host.id)).toBe('de');
    });

    it('requires a session', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: '/api/host/language',
        payload: { language: 'en' },
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe('host and player are independent', () => {
    it('keeps two accounts in two languages in the same browser', async () => {
      const host = await signIn(`coach-${Date.now()}`, 'TRAINER');
      const player = await signIn(`maya-${Date.now()}`);

      await app.inject({
        method: 'PUT',
        url: '/api/host/language',
        headers: { cookie: host.cookie, 'x-csrf-token': host.csrf },
        payload: { language: 'en' },
      });

      // The player account is untouched, and the player surface still says German.
      expect(await storedLanguage(player.id)).toBe('de');
      expect((await me(player, '/api/player-auth/me')).json().user.language).toBe('de');

      // Both sessions coexist: the host cookie request and the player cookie
      // request are resolved independently.
      const hostMe = await me(host);
      expect(hostMe.json().user.language).toBe('en');
    });
  });

  describe('an existing row written before the column existed', () => {
    it('reads as German without a backfill', async () => {
      const user = await createUser({
        username: `legacy-${Date.now()}`,
        password: 'correct-horse-battery',
      });
      // Simulate a pre-6.16 write: the column default is what the old row gets.
      await prisma.$executeRaw`UPDATE users SET language = DEFAULT WHERE id = ${user.id}`;

      const row = await prisma.user.findUnique({
        where: { id: user.id },
        select: { language: true },
      });
      expect(row?.language).toBe('de');
    });

    it('surfaces an unrecognised stored value as German', async () => {
      const user = await createUser({
        username: `edited-${Date.now()}`,
        password: 'correct-horse-battery',
      });
      await prisma.$executeRaw`UPDATE users SET language = 'fr' WHERE id = ${user.id}`;

      // `normaliseLanguage` sits on the read path, so the surface never sees `fr`.
      const publicUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(publicUser.language).toBe('fr');
      const session = await app.inject({
        method: 'POST',
        url: '/api/player-auth/login',
        payload: { username: user.username, password: 'correct-horse-battery' },
      });
      const setCookie = session.headers['set-cookie'];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(';')[0]!;
      const view = await app.inject({
        method: 'GET',
        url: '/api/player-auth/me',
        headers: { cookie },
      });
      expect(view.json().user.language).toBe('de');
    });
  });
});
