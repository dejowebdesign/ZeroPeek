/**
 * Background slots: which slots exist, which image each one currently holds and
 * how an image is swapped (Phase 6.17).
 *
 * **The catalogue decides the slots.** `BACKGROUND_CATALOGUE` in
 * `@zeropeek/shared` is the authority on how many backgrounds there are and what
 * they are called — exactly as it was before this phase. The `backgrounds` table
 * stores only what is different from the shipped state: a slot whose row is
 * missing simply *is* its shipped image. Consequence: no request, migration or
 * restart can add or remove a selectable background, because there is no code
 * path that creates a slot — an upload only ever writes to an id the catalogue
 * already lists.
 *
 * A swap is ordered so that a failure can never leave a slot showing something
 * broken:
 *
 *   1. the slot id must be a catalogue id,
 *   2. the bytes are validated (real format, size, dimensions),
 *   3. the file is written atomically and fsynced,
 *   4. the row is updated to point at it,
 *   5. on any failure in step 4 the previous file is put back before the error
 *      is reported.
 *
 * Uploads to the same slot are serialised per slot (`withSlotLock`) so two
 * concurrent requests cannot leave two files that both claim to be the slot's
 * image. Different slots stay independent.
 */

import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

import type { Background } from '@prisma/client';
import { BACKGROUND_CATALOGUE, findBackground, isBackgroundId } from '@zeropeek/shared';

import type { AppConfig } from '../config.js';
import { prisma } from '../db.js';
import { badRequest, notFound, payloadTooLarge, unsupportedMediaType } from '../errors.js';
import {
  atomicallyReplaceFile,
  backgroundFileName,
  inspectImage,
  removeBackgroundFile,
  type ImageRejection,
} from './backgroundImages.js';

/** One slot as the API and the clients see it. */
export interface BackgroundSlotView {
  /** Catalogue id — the value stored on a game and sent to every client. */
  id: string;
  /** Display name from the catalogue. */
  name: string;
  /** Catalogue delivery order. */
  order: number;
  /** True when the current image is an admin upload, false when it is shipped. */
  replaced: boolean;
  /** Cache token. Changes on every accepted swap or reset. */
  version: number;
  /** Public path a client must load. Already carries the cache token. */
  path: string;
  /** `Content-Type` of the current image (shipped slots: `image/webp`). */
  mimeType: string;
  /** Byte size of the current image; 0 for a shipped slot (served by the frontend). */
  sizeBytes: number;
  /** Stored file name; the shipped file name while the slot is unreplaced. */
  file: string;
}

/**
 * The public path of a slot's image.
 *
 * A shipped image keeps the static frontend path it has always had — nothing
 * about the ten delivered files moves. A replaced image is served by the backend
 * from its own asset store, with `?v=<version>` so the URL of a swapped image is
 * never the URL a browser or beamer already cached.
 */
export function backgroundPublicPath(id: string, version: number, replaced: boolean): string {
  const entry = findBackground(id);
  if (!replaced) return entry ? entry.path : BACKGROUND_CATALOGUE[0]!.path;
  return `/api/backgrounds/${id}/image?v=${version}`;
}

/** Merge one catalogue entry with its database row (which may not exist). */
function toView(
  entry: (typeof BACKGROUND_CATALOGUE)[number],
  row: Background | null,
): BackgroundSlotView {
  const replaced = row?.replaced === true;
  const version = row?.version ?? 1;
  return {
    id: entry.id,
    name: entry.name,
    // The catalogue position is the order: a stored `order` may disagree with a
    // renamed entry, and the catalogue is the authority on the display order.
    order: BACKGROUND_CATALOGUE.indexOf(entry),
    replaced,
    version,
    path: backgroundPublicPath(entry.id, version, replaced),
    mimeType: replaced ? (row?.mimeType ?? 'image/webp') : 'image/webp',
    sizeBytes: replaced ? (row?.sizeBytes ?? 0) : 0,
    file: row?.filename ?? entry.file,
  };
}

/**
 * Every slot, in catalogue order.
 *
 * The list is driven by the catalogue, so its length is the catalogue's length
 * and a stray row (from an old experiment or a hand-edited database) can never
 * add a selectable background.
 */
export async function listBackgroundSlots(): Promise<BackgroundSlotView[]> {
  const rows = await prisma.background.findMany();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return BACKGROUND_CATALOGUE.map((entry) => toView(entry, byId.get(entry.id) ?? null));
}

/** One slot by id, or a 404 for an id the catalogue does not list. */
export async function getBackgroundSlot(id: string): Promise<BackgroundSlotView> {
  const entry = findBackground(id);
  if (!entry) throw notFound('That background does not exist.');
  return toView(entry, await prisma.background.findUnique({ where: { id } }));
}

/**
 * Serialise operations on one slot.
 *
 * A promise chain per slot id: a new call waits for the previous one to settle,
 * whatever its outcome, and the entry is dropped when the queue drains. Two
 * uploads to the same slot therefore run one after the other, while uploads to
 * different slots never wait for each other.
 */
const slotQueues = new Map<string, Promise<void>>();

async function withSlotLock<T>(id: string, run: () => Promise<T>): Promise<T> {
  const previous = slotQueues.get(id);
  // Wait for the previous operation to settle, whichever way it settled: a
  // failed upload must not block the slot forever.
  const settled: Promise<void> = previous
    ? previous.then(
        () => undefined,
        () => undefined,
      )
    : Promise.resolve();
  const task = settled.then(run);
  // The queued promise must never reject, or the next caller would inherit this
  // call's error instead of running its own work.
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  slotQueues.set(id, tail);
  try {
    return await task;
  } finally {
    // Remove the entry only when this call is still the last one in line.
    if (slotQueues.get(id) === tail) slotQueues.delete(id);
  }
}

/** Turn a validation rejection into the matching API error. */
function rejectionToError(rejection: ImageRejection): Error {
  if (rejection.code === 'too_large') return payloadTooLarge(rejection.message);
  if (rejection.code === 'unsupported_type') return unsupportedMediaType(rejection.message);
  return badRequest(rejection.message, rejection.code);
}

export interface SwapResult {
  slot: BackgroundSlotView;
  /** What the slot held before, for the UI's confirmation message. */
  previous: { replaced: boolean; version: number };
}

/**
 * Replace a slot's image with `buffer`.
 *
 * Returns only when the file is on disk *and* the row points at it. If the
 * database step fails, the previous file is restored first, so the caller never
 * sees a slot whose stored row and stored image disagree.
 */
export async function swapBackgroundImage(
  config: AppConfig,
  id: string,
  buffer: Buffer,
): Promise<SwapResult> {
  const entry = findBackground(id);
  if (!entry) throw notFound('That background does not exist.');

  return withSlotLock(id, async () => {
    const inspected = inspectImage(buffer, { maxBytes: config.backgroundMaxBytes });
    if (!inspected.ok) throw rejectionToError(inspected);

    const row = await prisma.background.findUnique({ where: { id } });
    const previousFileName = row?.filename ?? entry.file;
    const newFileName = backgroundFileName(id, inspected.mime);

    const written = await atomicallyReplaceFile(config.backgroundAssetDir, newFileName, buffer);

    try {
      const saved = row
        ? await prisma.background.update({
            where: { id },
            data: {
              filename: newFileName,
              replaced: true,
              mimeType: inspected.mime,
              sizeBytes: inspected.byteSize,
              version: { increment: 1 },
            },
          })
        : await prisma.background.create({
            data: {
              id,
              filename: newFileName,
              replaced: true,
              mimeType: inspected.mime,
              sizeBytes: inspected.byteSize,
              version: 1,
              // Mirrors the catalogue order the migration seeds, so a slot
              // materialised at runtime sorts like every seeded one.
              order: BACKGROUND_CATALOGUE.indexOf(entry),
            },
          });

      // Only now is the old image disposable: the row no longer refers to it.
      if (written.retiredFile) {
        await removeBackgroundFile(config.backgroundAssetDir, written.retiredFile);
      }
      // A different format means a different file name, so the file the slot
      // used before is now unreferenced too.
      if (row?.replaced && previousFileName !== newFileName) {
        await removeBackgroundFile(config.backgroundAssetDir, previousFileName);
      }

      return {
        slot: toView(entry, saved),
        previous: { replaced: row?.replaced === true, version: row?.version ?? 1 },
      };
    } catch (error) {
      // Roll the store back to the image the row still names.
      await removeBackgroundFile(config.backgroundAssetDir, newFileName);
      if (written.retiredFile) {
        await restoreFile(config.backgroundAssetDir, written.retiredFile, previousFileName);
      }
      throw error;
    }
  });
}

/** Move a retired file back to the name the slot used before. */
async function restoreFile(
  directory: string,
  retiredName: string,
  targetName: string,
): Promise<void> {
  await rename(join(directory, retiredName), join(directory, targetName)).catch(() => undefined);
}

/**
 * Put a slot back to its shipped image: the row stops pointing at an upload and
 * the uploaded file is removed. The database is updated first, so a failure
 * cannot delete an image a slot still points at.
 */
export async function resetBackgroundImage(config: AppConfig, id: string): Promise<SwapResult> {
  const entry = findBackground(id);
  if (!entry) throw notFound('That background does not exist.');

  return withSlotLock(id, async () => {
    const row = await prisma.background.findUnique({ where: { id } });
    const previous = { replaced: row?.replaced === true, version: row?.version ?? 1 };

    // Only bump the version when something actually changes — resetting a slot
    // that already shows its shipped image is a no-op, not a new cache state.
    const needsUpdate = row !== null && (row.replaced || row.filename !== entry.file);
    const saved = needsUpdate
      ? await prisma.background.update({
          where: { id },
          data: {
            filename: entry.file,
            replaced: false,
            mimeType: 'image/webp',
            sizeBytes: 0,
            version: { increment: 1 },
          },
        })
      : row;

    // The upload is disposable only once the row no longer names it.
    if (row?.replaced) {
      await removeBackgroundFile(config.backgroundAssetDir, row.filename);
    }

    return { slot: toView(entry, saved), previous };
  });
}

export interface StoredImage {
  data: Buffer;
  mimeType: string;
  version: number;
}

/**
 * Read the image a slot currently holds, for `GET /api/backgrounds/:id/image`.
 *
 * Only replaced slots are served here: a shipped image keeps being served by the
 * frontend, so the backend never becomes a second copy of the delivered files.
 */
export async function readStoredBackgroundImage(
  config: AppConfig,
  id: string,
): Promise<StoredImage> {
  if (!isBackgroundId(id)) throw notFound('That background does not exist.');

  const row = await prisma.background.findUnique({ where: { id } });
  if (!row || !row.replaced) {
    throw notFound('This background is served as a static file, not from the asset store.');
  }

  const data = await readFile(join(config.backgroundAssetDir, row.filename)).catch(() => null);
  if (!data) {
    // The row claims an image that is not on disk. Report it as missing rather
    // than serving something else, so the admin sees the real state.
    throw notFound('The stored image for this background is missing.');
  }

  return { data, mimeType: row.mimeType, version: row.version };
}
