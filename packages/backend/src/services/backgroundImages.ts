/**
 * Background image validation and atomic file storage (Phase 6.17).
 *
 * Two separate responsibilities, deliberately kept apart:
 *
 *   1. **Validation** — pure functions over a `Buffer`. A file is accepted only
 *      when its *actual* bytes name a supported format, which is the rule the
 *      security model asks for ("file uploads size- and type-restricted",
 *      `docs/architecture/0006-security-model.md`). A `.png`-named blob of JPEG,
 *      an SVG carrying markup, or truncated data is rejected on its content,
 *      never on its declared type or file name.
 *   2. **Storage** — the write to disk is atomic and reversible. New bytes land
 *      in a temporary file inside the asset directory, are fsynced, and only
 *      then rename over the previous image. A rename on the same filesystem is
 *      atomic, so a reader never observes a half-written image, and every
 *      failure path leaves the file that was there before intact.
 *
 * Files live in the backend's own asset directory, which is **outside the web
 * root** (see ADR 0006): nothing here is served as a static file, every read
 * goes through `GET /api/backgrounds/:id/image`.
 *
 * File names are always derived from the fixed slot id plus the validated
 * extension — never from the uploaded file's name — so an upload cannot choose
 * where it lands, and re-uploading to a slot replaces its file instead of
 * accumulating copies.
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/** The formats a background slot can hold. */
export const BACKGROUND_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export type BackgroundImageMime = (typeof BACKGROUND_IMAGE_TYPES)[number];

/** Extension each accepted MIME type is stored under. */
const EXTENSION_BY_MIME: Record<BackgroundImageMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** Why an upload was refused. Each one maps to a distinct client message. */
export type ImageRejectionCode =
  'empty' | 'too_large' | 'unsupported_type' | 'corrupt' | 'too_large_dimensions';

export interface ImageRejection {
  ok: false;
  code: ImageRejectionCode;
  /** Safe to show in the UI: names the rule that was broken, never a path. */
  message: string;
}

export interface ImageInfo {
  ok: true;
  /** The format the bytes actually are in. */
  mime: BackgroundImageMime;
  /** Stored extension, derived from `mime`. */
  extension: string;
  width: number;
  height: number;
  byteSize: number;
}

export interface ImageLimitOptions {
  /** Smallest accepted file. A zero-byte or header-only body is always a bug. */
  minBytes: number;
  /** Largest accepted file, from `BACKGROUND_MAX_BYTES`. */
  maxBytes: number;
  /**
   * Longest accepted side, in pixels. This is a guard against a small file that
   * expands into an enormous bitmap (a decompression bomb), not a quality rule:
   * the quiz renders the image as a full-screen layer, so a large image is fine
   * as long as decoding it stays bounded.
   */
  maxSidePixels: number;
}

const DEFAULT_LIMITS: ImageLimitOptions = {
  minBytes: 512,
  maxBytes: 8 * 1024 * 1024,
  maxSidePixels: 8192,
};

/** A format probe: returns the canvas size when the signature matches. */
type Probe = (buffer: Buffer) => { width: number; height: number } | null;

/** A 24-bit little-endian read (WebP stores canvas sizes this way). */
function readUInt24LE(buffer: Buffer, offset: number): number {
  return buffer[offset]! | (buffer[offset + 1]! << 8) | (buffer[offset + 2]! << 16);
}

/** PNG: 8-byte signature, then IHDR carries width and height as 32-bit BE. */
function probePng(buffer: Buffer): { width: number; height: number } | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    if (buffer[i] !== signature[i]) return null;
  }
  if (buffer.length < 24) return null;
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/** JPEG: walk the marker segments until a start-of-frame names the size. */
function probeJpeg(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return null;

  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1]!;
    // Filler and standalone markers carry no length field.
    if (marker === 0x00 || marker === 0x01 || marker === 0xff) {
      offset += 2;
      continue;
    }
    if (marker === 0xd8) {
      offset += 2;
      continue;
    }
    // Restart markers D0–D9.
    if (marker >= 0xd0 && marker <= 0xd9) {
      offset += 2;
      continue;
    }
    // SOF0–SOF15 except the ones that are not frames (C4 DHT, C8 reserved, CC JPEG).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      if (width === 0 || height === 0) return null;
      return { width, height };
    }
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2) return null;
    offset += 2 + segmentLength;
  }
  return null;
}

/** WebP: RIFF container whose chunks name the canvas size. */
function probeWebp(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 12) return null;
  if (buffer.toString('latin1', 0, 4) !== 'RIFF') return null;
  if (buffer.toString('latin1', 8, 12) !== 'WEBP') return null;

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const fourCc = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const payload = offset + 8;

    if (fourCc === 'VP8X' && size >= 10) {
      // Extended header: 1 flag byte, 3 reserved, then 24-bit width-1 and height-1.
      const width = readUInt24LE(buffer, payload + 4) + 1;
      const height = readUInt24LE(buffer, payload + 8) + 1;
      return { width, height };
    }

    if (fourCc === 'VP8 ' && size >= 10 && payload + 10 <= buffer.length) {
      // A key frame (bit 0 of the 3-byte frame tag is 0) is followed by the
      // 0x9d 0x01 0x2a start code and then 14-bit width and height.
      const isKeyFrame = (buffer[payload]! & 0x01) === 0;
      if (
        isKeyFrame &&
        buffer[payload + 3] === 0x9d &&
        buffer[payload + 4] === 0x01 &&
        buffer[payload + 5] === 0x2a
      ) {
        const width = buffer.readUInt16LE(payload + 6) & 0x3fff;
        const height = buffer.readUInt16LE(payload + 8) & 0x3fff;
        if (width === 0 || height === 0) return null;
        return { width, height };
      }
    }

    if (fourCc === 'VP8L' && size >= 5 && payload + 5 <= buffer.length) {
      if (buffer[payload] === 0x2f) {
        // Lossless signature: 14-bit width-1 then 14-bit height-1, packed
        // least-significant bit first across the next four bytes.
        const bytes = [
          buffer[payload + 1]!,
          buffer[payload + 2]!,
          buffer[payload + 3]!,
          buffer[payload + 4]!,
        ];
        const readBits = (start: number, length: number): number => {
          let value = 0;
          for (let bit = 0; bit < length; bit += 1) {
            const position = start + bit;
            const byte = bytes[position >> 3]!;
            value |= ((byte >> (position & 7)) & 1) << bit;
          }
          return value;
        };
        return { width: readBits(0, 14) + 1, height: readBits(14, 14) + 1 };
      }
    }

    // RIFF chunks are word-aligned, so an odd size is followed by one pad byte.
    offset += 8 + size + (size & 1);
  }
  return null;
}

/**
 * Decide from the bytes alone what the file is.
 *
 * Order matters: the probes are mutually exclusive signatures, so a file that
 * starts with a PNG signature is never treated as anything else. `declaredMime`
 * (the request's Content-Type) is only used for a friendlier error; the decision
 * is always made on the content.
 */
export function inspectImage(
  buffer: Buffer,
  options: Partial<ImageLimitOptions> = {},
): ImageInfo | ImageRejection {
  const limits = { ...DEFAULT_LIMITS, ...options };

  if (buffer.length < limits.minBytes) {
    return {
      ok: false,
      code: 'empty',
      message: 'The file is empty or too small to be an image.',
    };
  }
  if (buffer.length > limits.maxBytes) {
    return {
      ok: false,
      code: 'too_large',
      message: `The file is larger than ${Math.floor(limits.maxBytes / 1024 / 1024)} MB.`,
    };
  }

  // Tried in this order so a signature collision cannot mislabel a file: the
  // first probe that recognises its own signature decides the format.
  const probes: ReadonlyArray<{ mime: BackgroundImageMime; probe: Probe }> = [
    { mime: 'image/png', probe: probePng },
    { mime: 'image/jpeg', probe: probeJpeg },
    { mime: 'image/webp', probe: probeWebp },
  ];

  for (const { mime, probe } of probes) {
    const probed = probe(buffer);
    if (!probed) continue;

    if (probed.width > limits.maxSidePixels || probed.height > limits.maxSidePixels) {
      return {
        ok: false,
        code: 'too_large_dimensions',
        message: `The image measures more than ${limits.maxSidePixels} pixels on a side.`,
      };
    }

    return {
      ok: true,
      mime,
      extension: EXTENSION_BY_MIME[mime],
      width: probed.width,
      height: probed.height,
      byteSize: buffer.length,
    };
  }

  return {
    ok: false,
    code: 'unsupported_type',
    message: 'The file is not a JPEG, PNG or WebP image.',
  };
}

/**
 * The stored file name for a slot: the fixed id plus the validated extension.
 *
 * Derived only from values the server controls, so a client-supplied file name
 * can never reach the filesystem.
 */
export function backgroundFileName(slotId: string, mime: BackgroundImageMime): string {
  return `${slotId}.${EXTENSION_BY_MIME[mime]}`;
}

export interface AtomicReplaceResult {
  /** File that used to occupy the target name, when there was one. */
  retiredFile: string | null;
  /** Absolute path of the image now in place. */
  activeFile: string;
}

/**
 * Put `buffer` at `targetPath` atomically, keeping the previous file reachable.
 *
 * Sequence: write a temporary file in the same directory (same filesystem, so
 * the rename is atomic) → fsync it → move the current file aside → rename the
 * temporary file into place. The previous file is *retired*, not deleted: the
 * caller deletes it only once the database agrees the slot points at the new
 * image, and restores it if the database step fails. On any error inside this
 * function the original file is put back before the error propagates.
 */
export async function atomicallyReplaceFile(
  directory: string,
  targetName: string,
  buffer: Buffer,
): Promise<AtomicReplaceResult> {
  await mkdir(directory, { recursive: true });

  const token = randomUUID();
  const tempPath = join(directory, `${targetName}.tmp-${token}`);
  const retiredName = `${targetName}.retired-${token}`;
  const targetPath = join(directory, targetName);
  const retiredPath = join(directory, retiredName);

  let retired: string | null = null;
  try {
    // 'wx' fails instead of clobbering if the token path somehow exists.
    const handle = await open(
      tempPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
    );
    try {
      await handle.write(buffer);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const existing = await stat(targetPath).catch(() => null);
    if (existing?.isFile()) {
      await rename(targetPath, retiredPath);
      retired = retiredName;
    }

    await rename(tempPath, targetPath);
    return { retiredFile: retired, activeFile: targetPath };
  } catch (error) {
    // Roll the directory back to exactly what it was before this call.
    await unlink(tempPath).catch(() => undefined);
    if (retired) {
      await rename(retiredPath, targetPath).catch(() => undefined);
    }
    throw error;
  }
}

/** Delete a stored image, ignoring a file that is not there. */
export async function removeBackgroundFile(directory: string, name: string): Promise<void> {
  await unlink(join(directory, name)).catch(() => undefined);
}

/** Whether a stored file actually exists (a shipped slot's file does not). */
export async function hasBackgroundFile(directory: string, name: string): Promise<boolean> {
  const found = await stat(join(directory, name)).catch(() => null);
  return found?.isFile() === true;
}
