/**
 * The background manifest the server publishes (Phase 6.17).
 *
 * A background id is stable forever; the *file* behind it is not. The backend
 * answers `GET /api/backgrounds` with the path every client must currently load:
 * the untouched static file for a shipped slot, and a cache-versioned backend URL
 * for a slot whose image an admin replaced. This module holds that manifest in
 * memory and hands it to `backgroundPath()`, so the existing id-based selection —
 * manual pick, random pick, carousel — keeps working with no change of its own.
 *
 * Why the manifest has to be fetched at all: the frontend container serves the
 * files baked into its image. An upload can therefore never appear from
 * `/backgrounds/…`, and a client that only knows the static path would keep
 * showing the shipped image forever. The manifest is the seam that makes a new
 * file reachable.
 *
 * Failure is deliberately quiet: if the request fails, the last known manifest
 * stays in place, and with no manifest at all `backgroundPath()` falls back to
 * the shipped files — the state the app was in before this phase. A background
 * surface can therefore never be blanked by a failed manifest request.
 */

import { toBackgroundOverrides, type BackgroundOverrides } from '@zeropeek/shared';

import { get } from './api.js';

/** One slot as `GET /api/backgrounds` reports it. */
export interface BackgroundManifestEntry {
  id: string;
  name: string;
  order: number;
  /** True when the current image is an admin upload. */
  replaced: boolean;
  version: number;
  path: string;
  mimeType: string;
  sizeBytes: number;
  file: string;
}

let overrides: BackgroundOverrides = new Map();
/** One in-flight request, so a burst of events cannot trigger a burst of fetches. */
let inflight: Promise<BackgroundOverrides> | null = null;

/**
 * Fetch the manifest and remember it.
 *
 * Concurrent callers share one request. A failed request keeps the previous
 * manifest rather than clearing it, so a network hiccup cannot fall back to an
 * older image while a newer one is live.
 */
export function refreshBackgroundManifest(): Promise<BackgroundOverrides> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const payload = await get<{ backgrounds?: BackgroundManifestEntry[] }>('/api/backgrounds');
      overrides = toBackgroundOverrides(payload?.backgrounds ?? []);
    } catch {
      // Keep whatever is known. `backgroundPath()` still resolves the shipped
      // files, which is the pre-Phase-6.17 behaviour.
    } finally {
      inflight = null;
    }
    return overrides;
  })();
  return inflight;
}

/** The manifest currently in force (empty map until the first fetch succeeds). */
export function getBackgroundOverrides(): BackgroundOverrides {
  return overrides;
}

/** Replace the in-memory manifest (used by the admin UI right after an upload). */
export function applyBackgroundManifest(
  entries: readonly BackgroundManifestEntry[],
): BackgroundOverrides {
  overrides = toBackgroundOverrides(entries);
  return overrides;
}
