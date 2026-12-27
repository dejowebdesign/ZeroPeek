/**
 * Admin background management against a real PostgreSQL (Phase 6.17).
 *
 * The CI runs `prisma migrate deploy` before the suites, so this file does not
 * create the table itself — it verifies what the migration produced (ten fixed
 * slots, no more, no less) and then exercises the whole lifecycle through the
 * HTTP API: upload, serve, replace, reject, reset, and survival across an app
 * restart against a persistent asset directory.
 *
 * Skipped when no database is reachable, like every other integration suite.
 *
 * Upload shapes covered deliberately (multipart is *not* automatic in Fastify):
 *   - a raw image body with `Content-Type: image/...`
 *   - `multipart/form-data` with a single `file` part (`@fastify/multipart`)
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { BACKGROUND_CATALOGUE, BACKGROUND_IDS } from '@zeropeek/shared';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { prisma } from './db.js';
import { createUser } from './services/userService.js';
import { canConnect, resetDatabase } from './testing/db.js';

const available = await canConnect();

/** One of the shipped images, used as a fixture for a *valid* upload. */
const SHIPPED_WEBP = readFileSync(
  new URL(
    '../../frontend/public/backgrounds/zeropeek_palmen_tron_background.webp',
    import.meta.url,
  ),
);
const SHIPPED_WEBP_2 = readFileSync(
  new URL('../../frontend/public/backgrounds/zeropeek_synthwave_skyline.webp', import.meta.url),
);

/** A file bigger than the configured 1 MiB test limit, with a real WebP header. */
function oversizedWebp(): Buffer {
  const padding = Buffer.alloc(1024 * 1024, 0x20);
  return Buffer.concat([SHIPPED_WEBP.subarray(0, 64), padding]);
}

/** One `multipart/form-data` body with a single `file` part. */
function multipartBody(
  file: Buffer,
  filename = 'upload.webp',
  field = 'file',
): {
  body: Buffer;
  contentType: string;
} {
  const boundary = '----zeropeek-test-boundary';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
    'latin1',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1');
  return {
    body: Buffer.concat([head, file, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe.skipIf(!available)('admin background management (PostgreSQL)', () => {
  let app: FastifyInstance;
  let config: ReturnType<typeof loadConfig>;
  let assetDir: string;
  let adminCookie = '';
  let adminCsrf = '';

  const slotId = BACKGROUND_IDS[0]!;
  const otherSlotId = BACKGROUND_IDS[1]!;

  beforeAll(async () => {
    // A fresh directory per run: it stands for the mounted volume. It is not
    // under any static web root — the only way to read a stored file back is
    // the API route.
    assetDir = mkdtempSync(join(tmpdir(), 'zeropeek-backgrounds-'));
    config = loadConfig({
      NODE_ENV: 'test',
      COOKIE_SECURE: 'false',
      BACKGROUND_ASSET_DIR: assetDir,
      BACKGROUND_MAX_BYTES: String(1024 * 1024),
    });
    app = await buildApp({ config });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    rmSync(assetDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // A pristine asset directory per test — the same isolation the DB reset
    // gives the rows. Any file left over from the previous test would make
    // "nothing was stored" assertions meaningless.
    for (const entry of readdirSync(assetDir)) rmSync(join(assetDir, entry), { force: true });

    await resetDatabase(prisma);
    await createUser({ username: 'root', password: 'correct-horse-battery', role: 'ADMIN' });
    await createUser({ username: 'trainer', password: 'correct-horse-battery', role: 'TRAINER' });

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'root', password: 'correct-horse-battery' },
    });
    expect(login.statusCode).toBe(200);
    const setCookie = login.headers['set-cookie'];
    adminCookie = (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(';')[0]!;
    adminCsrf = login.json().csrfToken as string;
  });

  const asAdmin = (
    method: 'GET' | 'PUT' | 'DELETE',
    url: string,
    options: { body?: Buffer; contentType?: string } = {},
  ) =>
    app.inject({
      method,
      url,
      headers: {
        cookie: adminCookie,
        'x-csrf-token': adminCsrf,
        ...(options.contentType ? { 'content-type': options.contentType } : {}),
      },
      ...(options.body ? { payload: options.body } : {}),
    });

  const anonymous = (method: 'GET', url: string, headers: Record<string, string> = {}) =>
    app.inject({ method, url, headers });

  /** The files currently in the asset directory (no subdirectories by design). */
  const storedFiles = (): string[] => readdirSync(assetDir).sort();

  describe('the migrated slots', () => {
    it('are exactly the ten catalogue entries, in catalogue order', async () => {
      const rows = await prisma.background.findMany({ orderBy: { order: 'asc' } });
      expect(rows.map((row) => row.id)).toEqual([...BACKGROUND_IDS]);
      expect(rows.map((row) => row.filename)).toEqual(
        BACKGROUND_CATALOGUE.map((entry) => entry.file),
      );
      expect(rows.every((row) => !row.replaced && row.version === 1)).toBe(true);
    });

    it('are published through the public manifest', async () => {
      const response = await anonymous('GET', '/api/backgrounds');
      expect(response.statusCode).toBe(200);
      const { backgrounds } = response.json();
      expect(backgrounds.map((entry: { id: string }) => entry.id)).toEqual([...BACKGROUND_IDS]);
      expect(backgrounds[0]!.path).toBe(BACKGROUND_CATALOGUE[0]!.path);
      expect(backgrounds.every((entry: { replaced: boolean }) => !entry.replaced)).toBe(true);
    });

    it('are served from the static file, not the image route', async () => {
      // An untouched slot has no stored bytes; the frontend loads the shipped
      // file, and the image route has nothing to answer with.
      const response = await anonymous('GET', `/api/backgrounds/${slotId}/image`);
      expect(response.statusCode).toBe(404);
    });
  });

  describe('the admin listing', () => {
    it('is visible to admins only', async () => {
      const ok = await asAdmin('GET', '/api/admin/backgrounds');
      expect(ok.statusCode).toBe(200);
      expect(ok.json().backgrounds).toHaveLength(10);

      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'trainer', password: 'correct-horse-battery' },
      });
      const trainerCookie = String(login.headers['set-cookie']).split(';')[0]!;
      const trainerCsrf = login.json().csrfToken as string;
      const forbidden = await app.inject({
        method: 'GET',
        url: '/api/admin/backgrounds',
        headers: { cookie: trainerCookie, 'x-csrf-token': trainerCsrf },
      });
      expect(forbidden.statusCode).toBe(403);

      const anon = await anonymous('GET', '/api/admin/backgrounds');
      expect(anon.statusCode).toBe(401);
    });
  });

  describe('uploading', () => {
    it('accepts a raw image body and points the slot at it', async () => {
      const response = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: SHIPPED_WEBP,
        contentType: 'image/webp',
      });
      expect(response.statusCode).toBe(200);

      const { background } = response.json();
      expect(background).toMatchObject({
        id: slotId,
        replaced: true,
        version: 2,
        mimeType: 'image/webp',
        sizeBytes: SHIPPED_WEBP.length,
        path: `/api/backgrounds/${slotId}/image?v=2`,
      });

      // The stored file carries the slot id, never the uploaded file name.
      expect(storedFiles()).toEqual([`${slotId}.webp`]);
      const row = await prisma.background.findUniqueOrThrow({ where: { id: slotId } });
      expect(row.filename).toBe(`${slotId}.webp`);
      expect(row.replaced).toBe(true);

      // And the public manifest now routes clients through the image route.
      const manifest = await anonymous('GET', '/api/backgrounds');
      expect(manifest.json().backgrounds[0]!.path).toBe(`/api/backgrounds/${slotId}/image?v=2`);
    });

    it('accepts multipart with a `file` part', async () => {
      const upload = multipartBody(SHIPPED_WEBP_2, 'skyline.webp');
      const response = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: upload.body,
        contentType: upload.contentType,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().background).toMatchObject({ replaced: true, version: 2 });
      expect(storedFiles()).toEqual([`${slotId}.webp`]);
    });

    it('replaces the previous upload instead of accumulating files', async () => {
      await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: SHIPPED_WEBP,
        contentType: 'image/webp',
      });
      const second = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: multipartBody(SHIPPED_WEBP_2).body,
        contentType: multipartBody(SHIPPED_WEBP_2).contentType,
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().background.version).toBe(3);
      // Exactly one file — no temp leftovers, no retired copies.
      expect(storedFiles()).toEqual([`${slotId}.webp`]);
    });

    it('never creates additional slots', async () => {
      await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: SHIPPED_WEBP,
        contentType: 'image/webp',
      });
      expect(await prisma.background.count()).toBe(10);
      const manifest = await anonymous('GET', '/api/backgrounds');
      expect(manifest.json().backgrounds).toHaveLength(10);
    });
  });

  describe('rejecting bad uploads', () => {
    it('refuses a body that is not an image', async () => {
      const response = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: Buffer.from('just some text, certainly not a picture', 'utf8'),
        contentType: 'text/plain',
      });
      // Fastify has no parser for `text/plain`; the route would reject the type
      // too. Either way: 415, and nothing was stored.
      expect(response.statusCode).toBe(415);
      expect(storedFiles()).toEqual([]);
    });

    it('refuses a file whose name lies about its content', async () => {
      // A PNG file name, declared as PNG — the bytes are not a PNG.
      const upload = multipartBody(Buffer.from('pretending to be a png', 'utf8'), 'cute.png');
      const response = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: upload.body,
        contentType: upload.contentType,
      });
      expect(response.statusCode).toBe(400);
      expect(['empty', 'unsupported_type']).toContain(response.json().error.code);
      expect(storedFiles()).toEqual([]);
    });

    it('refuses files over the size limit', async () => {
      const raw = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: oversizedWebp(),
        contentType: 'image/webp',
      });
      expect(raw.statusCode).toBe(413);

      const upload = multipartBody(oversizedWebp());
      const viaMultipart = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: upload.body,
        contentType: upload.contentType,
      });
      expect(viaMultipart.statusCode).toBe(413);
      expect(storedFiles()).toEqual([]);
      expect(await prisma.background.findUniqueOrThrow({ where: { id: slotId } })).toMatchObject({
        replaced: false,
        version: 1,
      });
    });

    it('refuses a multipart request without the `file` field', async () => {
      const upload = multipartBody(SHIPPED_WEBP, 'x.webp', 'image');
      const response = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: upload.body,
        contentType: upload.contentType,
      });
      expect(response.statusCode).toBe(400);
      expect(storedFiles()).toEqual([]);
    });

    it('refuses an empty body and an unknown slot', async () => {
      const empty = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: Buffer.alloc(0),
        contentType: 'image/webp',
      });
      expect([400, 415]).toContain(empty.statusCode);
      expect(storedFiles()).toEqual([]);
      const unknown = await asAdmin('PUT', '/api/admin/backgrounds/not-a-slot/image', {
        body: SHIPPED_WEBP,
        contentType: 'image/webp',
      });
      expect(unknown.statusCode).toBe(404);
    });

    it('requires admin and CSRF', async () => {
      const noCsrf = await app.inject({
        method: 'PUT',
        url: `/api/admin/backgrounds/${slotId}/image`,
        headers: { cookie: adminCookie, 'content-type': 'image/webp' },
        payload: SHIPPED_WEBP,
      });
      expect(noCsrf.statusCode).toBe(403);
      expect(storedFiles()).toEqual([]);
    });
  });

  describe('serving a replaced image', () => {
    beforeEach(async () => {
      const response = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: SHIPPED_WEBP,
        contentType: 'image/webp',
      });
      expect(response.statusCode).toBe(200);
    });

    it('returns the bytes with cacheable, version-stamped headers', async () => {
      const response = await anonymous('GET', `/api/backgrounds/${slotId}/image?v=2`);
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(SHIPPED_WEBP);
      expect(response.headers['content-type']).toContain('image/webp');
      expect(String(response.headers['cache-control'])).toContain('immutable');
      // The ETag names the slot and its version, so a stale client cannot
      // confirm an outdated image.
      expect(String(response.headers.etag)).toBe(`"bg-${slotId}-v2"`);
    });

    it('answers If-None-Match with 304', async () => {
      const first = await anonymous('GET', `/api/backgrounds/${slotId}/image?v=2`);
      const again = await anonymous('GET', `/api/backgrounds/${slotId}/image?v=2`, {
        'if-none-match': String(first.headers.etag),
      });
      expect(again.statusCode).toBe(304);
    });

    it('changes the URL with every replacement, so open pages can load the new version', async () => {
      const manifest = await anonymous('GET', '/api/backgrounds');
      expect(manifest.json().backgrounds[0]!.path).toBe(`/api/backgrounds/${slotId}/image?v=2`);

      const replaced = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: SHIPPED_WEBP_2,
        contentType: 'image/webp',
      });
      expect(replaced.statusCode).toBe(200);

      const next = await anonymous('GET', '/api/backgrounds');
      const newPath = next.json().backgrounds[0]!.path as string;
      expect(newPath).toBe(`/api/backgrounds/${slotId}/image?v=3`);
      expect(newPath).not.toBe(manifest.json().backgrounds[0]!.path);

      // A client still showing the old URL gets the new bytes, because the old
      // path is versionless too and answers with what is stored now.
      const current = await anonymous('GET', `/api/backgrounds/${slotId}/image`);
      expect(current.rawPayload).toEqual(SHIPPED_WEBP_2);
    });
  });

  describe('resetting a slot', () => {
    it('removes the upload and restores the shipped file reference', async () => {
      await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: SHIPPED_WEBP,
        contentType: 'image/webp',
      });
      const response = await asAdmin('DELETE', `/api/admin/backgrounds/${slotId}/image`);
      expect(response.statusCode).toBe(200);
      // Upload bumped 1 -> 2, the reset bumps again so every open page sees a
      // new cache state.
      expect(response.json().background).toMatchObject({
        replaced: false,
        version: 3,
        path: BACKGROUND_CATALOGUE[0]!.path,
      });

      expect(storedFiles()).toEqual([]);
      const row = await prisma.background.findUniqueOrThrow({ where: { id: slotId } });
      expect(row.filename).toBe(BACKGROUND_CATALOGUE[0]!.file);

      const image = await anonymous('GET', `/api/backgrounds/${slotId}/image`);
      expect(image.statusCode).toBe(404);
    });

    it('is idempotent', async () => {
      const twice = await asAdmin('DELETE', `/api/admin/backgrounds/${slotId}/image`);
      expect(twice.statusCode).toBe(200);
      expect(twice.json().background.version).toBe(1);
    });
  });

  describe('concurrent uploads to one slot', () => {
    it('leaves a consistent file, version and manifest', async () => {
      const uploads = await Promise.all(
        [SHIPPED_WEBP, SHIPPED_WEBP_2, SHIPPED_WEBP, SHIPPED_WEBP_2].map((bytes) =>
          asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
            body: bytes,
            contentType: 'image/webp',
          }),
        ),
      );
      expect(uploads.map((response) => response.statusCode)).toEqual([200, 200, 200, 200]);

      const row = await prisma.background.findUniqueOrThrow({ where: { id: slotId } });
      expect(row.version).toBe(5); // 1 seeded + 4 uploads
      expect(row.replaced).toBe(true);
      // No torn or leftover files: exactly the one active image.
      expect(storedFiles()).toEqual([`${slotId}.webp`]);

      // The served bytes are one of the uploads, whole — never a mix.
      const served = await anonymous('GET', `/api/backgrounds/${slotId}/image`);
      expect(served.statusCode).toBe(200);
      const match = [SHIPPED_WEBP, SHIPPED_WEBP_2].some((candidate) =>
        served.rawPayload.equals(candidate),
      );
      expect(match).toBe(true);
      expect(served.rawPayload.length).toBe(row.sizeBytes);
    });

    it('keeps distinct slots independent', async () => {
      await Promise.all([
        asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
          body: SHIPPED_WEBP,
          contentType: 'image/webp',
        }),
        asAdmin('PUT', `/api/admin/backgrounds/${otherSlotId}/image`, {
          body: SHIPPED_WEBP_2,
          contentType: 'image/webp',
        }),
      ]);
      const rows = await prisma.background.findMany({ orderBy: { order: 'asc' } });
      expect(rows.filter((row) => row.replaced)).toHaveLength(2);
      expect(storedFiles()).toEqual([`${slotId}.webp`, `${otherSlotId}.webp`].sort());
      expect(await prisma.background.count()).toBe(10);
    });
  });

  describe('surviving an app restart', () => {
    it('reads the stored image back from the same directory after a rebuild', async () => {
      // Upload once, tear the app down completely, and bring it back up with a
      // new instance — the same thing a container restart does to the process.
      const upload = await asAdmin('PUT', `/api/admin/backgrounds/${slotId}/image`, {
        body: SHIPPED_WEBP,
        contentType: 'image/webp',
      });
      expect(upload.statusCode).toBe(200);

      // Tear the app down completely and bring it back up with a new instance —
      // the same thing a container restart does to the process. `config`, and
      // with it the asset directory, stays the same: that is the mounted volume.
      await app.close();

      app = await buildApp({ config });
      await app.ready();

      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'root', password: 'correct-horse-battery' },
      });
      adminCookie = String(login.headers['set-cookie']).split(';')[0]!;
      adminCsrf = login.json().csrfToken as string;

      expect(existsSync(join(assetDir, `${slotId}.webp`))).toBe(true);
      const served = await anonymous('GET', `/api/backgrounds/${slotId}/image?v=2`);
      expect(served.statusCode).toBe(200);
      expect(served.rawPayload).toEqual(SHIPPED_WEBP);

      const manifest = await anonymous('GET', '/api/backgrounds');
      expect(manifest.json().backgrounds[0]!.path).toBe(`/api/backgrounds/${slotId}/image?v=2`);
    });
  });
});
