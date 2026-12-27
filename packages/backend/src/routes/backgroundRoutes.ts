/**
 * Background routes (Phase 6.17).
 *
 * Four endpoints:
 *
 *   `GET    /api/backgrounds`                  public manifest
 *   `GET    /api/backgrounds/:id/image`        the image a replaced slot holds
 *   `PUT    /api/admin/backgrounds/:id/image`  upload (ADMIN)
 *   `DELETE /api/admin/backgrounds/:id/image`  back to the shipped image (ADMIN)
 *
 * **Which upload formats are accepted** — stated exactly, because Fastify does
 * not accept `multipart/form-data` on its own:
 *
 *   1. `multipart/form-data` with **exactly one file field named `file`**,
 *      handled by the `@fastify/multipart` plugin registered in `app.ts`.
 *      Additional fields are read but ignored; a second file is rejected.
 *   2. A **raw binary body** whose `Content-Type` is `image/jpeg`, `image/png`
 *      or `image/webp`, handled by the three content-type parsers registered
 *      below, which hand the untouched bytes to the service.
 *
 *   Anything else — `application/json`, a missing `Content-Type`, a
 *   `multipart` request without a `file` field — is a 400 or a 415. The declared
 *   type is never trusted either way: the service re-identifies the format from
 *   the bytes (see `services/backgroundImages.ts`).
 *
 * Both paths share the same limits: `BACKGROUND_MAX_BYTES` is applied to the
 * request body *and* to the multipart part, and the service applies it a third
 * time to the buffered bytes.
 *
 * The manifest is public because every surface needs it (host, players, beamer)
 * and it contains nothing private: ids, names, order and cache-versioned paths.
 * The uploaded bytes themselves are only reachable through the image endpoint.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { BACKGROUND_IMAGE_TYPES } from '../services/backgroundImages.js';
import {
  getBackgroundSlot,
  listBackgroundSlots,
  readStoredBackgroundImage,
  resetBackgroundImage,
  swapBackgroundImage,
} from '../services/backgroundService.js';
import { engine } from '../services/engine.js';
import { badRequest, payloadTooLarge, unsupportedMediaType } from '../errors.js';
import type { AppConfig } from '../config.js';
import { requireAdmin } from '../sessions.js';

/** One year, the maximum `max-age` a URL can carry safely. */
const IMAGE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** `multipart/form-data`, `application/json`, … without parameters. */
function baseContentType(header: string | undefined): string {
  return (header ?? '').split(';')[0]!.trim().toLowerCase();
}

/** Whether a multipart failure is one the client can act on. */
function multipartError(error: unknown): Error {
  const code = (error as { code?: string })?.code ?? '';
  if (code === 'FST_REQ_FILE_TOO_LARGE') {
    return payloadTooLarge('The uploaded file is larger than the allowed maximum.');
  }
  if (code === 'FST_PARTS_LIMIT') {
    return badRequest('Only one file may be uploaded at a time.', 'too_many_files');
  }
  return badRequest('The multipart body could not be read.', 'malformed_multipart');
}

/**
 * Collect the uploaded bytes from either accepted request shape.
 */
async function readUpload(request: FastifyRequest, config: AppConfig): Promise<Buffer> {
  const contentType = baseContentType(request.headers['content-type']);

  if (contentType === 'multipart/form-data') {
    let part;
    try {
      part = await request.file({ limits: { fileSize: config.backgroundMaxBytes, files: 1 } });
    } catch (error) {
      throw multipartError(error);
    }
    if (!part) {
      throw badRequest('Send a multipart form with a file field named "file".', 'missing_file');
    }
    if (part.fieldname !== 'file') {
      throw badRequest('The file field must be named "file".', 'wrong_field');
    }
    const buffer = await part.toBuffer();
    // `truncated` is set when the part exceeded `limits.fileSize` and the stream
    // was cut off: a half file must never be stored.
    if (part.file.truncated) {
      throw payloadTooLarge('The uploaded file is larger than the allowed maximum.');
    }
    return buffer;
  }

  if (!(BACKGROUND_IMAGE_TYPES as readonly string[]).includes(contentType)) {
    throw unsupportedMediaType(
      'Upload either multipart/form-data with a "file" field, or a raw image/jpeg, image/png or image/webp body.',
    );
  }

  // The content-type parsers below deliver the raw bytes as a Buffer.
  const body = request.body as unknown;
  if (!Buffer.isBuffer(body)) {
    throw badRequest('The request body is not the image itself.', 'invalid_body');
  }
  return body;
}

export function registerBackgroundRoutes(app: FastifyInstance, config: AppConfig): void {
  const adminGuard = { preHandler: requireAdmin(config) };

  // Raw-body uploads: hand the untouched bytes over, no decoding, no wrapper.
  // `parseAs: 'buffer'` means Fastify already enforced the route's `bodyLimit`
  // before the handler runs.
  app.addContentTypeParser(
    [...BACKGROUND_IMAGE_TYPES],
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );

  /**
   * The manifest every surface resolves background ids through. `path` is what a
   * client must load: the untouched static file for a shipped slot, the
   * cache-versioned backend URL for a replaced one.
   */
  app.get('/api/backgrounds', async () => ({ backgrounds: await listBackgroundSlots() }));

  /** One slot, for the picker previews and for diagnostics. */
  app.get<{ Params: { id: string } }>('/api/backgrounds/:id', async (request) =>
    getBackgroundSlot(request.params.id),
  );

  /**
   * The bytes of a replaced slot.
   *
   * Cached forever — and that is safe only because the URL carries the version:
   * a swap increments `version`, which changes the URL, which is why a beamer
   * holding the old bytes cannot reuse them for the new image.
   */
  app.get<{ Params: { id: string } }>(
    '/api/backgrounds/:id/image',
    async (request, reply: FastifyReply) => {
      const image = await readStoredBackgroundImage(config, request.params.id);
      const etag = `"bg-${request.params.id}-v${image.version}"`;

      if (request.headers['if-none-match'] === etag) {
        return reply.status(304).header('ETag', etag).send();
      }

      return reply
        .status(200)
        .header('Content-Type', image.mimeType)
        .header('ETag', etag)
        .header('Cache-Control', `public, max-age=${IMAGE_MAX_AGE_SECONDS}, immutable`)
        .header('Content-Length', String(image.data.byteLength))
        .send(image.data);
    },
  );

  /** The same list for the admin grid, including size and MIME type. */
  app.get('/api/admin/backgrounds', adminGuard, async () => ({
    backgrounds: await listBackgroundSlots(),
  }));

  /**
   * Replace one slot's image.
   *
   * `bodyLimit` refuses an oversized body before any of it is buffered or
   * written, which is the first of the three size gates.
   */
  app.put<{ Params: { id: string } }>(
    '/api/admin/backgrounds/:id/image',
    { ...adminGuard, bodyLimit: config.backgroundMaxBytes },
    async (request) => {
      const buffer = await readUpload(request, config);
      const result = await swapBackgroundImage(config, request.params.id, buffer);

      // Surfaces that are already open need the new URL. Re-announcing the
      // *unchanged* background id makes them re-resolve it and load the new
      // version; the round's selection itself is not touched.
      const announced = await engine.announceBackgroundForSlot(result.slot.id);

      return {
        background: result.slot,
        previous: result.previous,
        announced,
      };
    },
  );

  /** Back to the shipped image: the upload is removed, the slot stays. */
  app.delete<{ Params: { id: string } }>(
    '/api/admin/backgrounds/:id/image',
    adminGuard,
    async (request) => {
      const result = await resetBackgroundImage(config, request.params.id);
      const announced = await engine.announceBackgroundForSlot(result.slot.id);
      return { background: result.slot, previous: result.previous, announced };
    },
  );
}
