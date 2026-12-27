# ADR 0008 – Background images: fixed catalogue, admin uploads, persistent storage

- **Status:** Accepted
- **Date:** 2026-12-27
- **Phase:** 6.17

## Context

ZeroPeek ships ten fixed round backgrounds (catalogue in `packages/shared`, static files in the
frontend image). Phase 6.17 lets a trainer or admin replace the image behind any one of them
without changing the selection: no new background slots, no reordering, no additional images.
Replaced images must survive container rebuilds and must be loadable on pages that are already
open.

Constraints in force:

- ADR 0004 – PostgreSQL + Prisma; no SQLite-specific migration.
- ADR 0006 – uploads stay size- and type-limited, are stored **outside** every web root, and the
  route is admin-guarded (session + CSRF).
- ADR 0007 – Docker Compose deployment; the frontend container serves only the static files baked
  into its image.

## Decision

**Catalogue is fixed, the image behind it is not.** Ten rows exist in a `backgrounds` table,
seeded by the migration `20261227000000_add_backgrounds_table` (PostgreSQL-only SQL, run through
`prisma migrate deploy`, verified against a local PostgreSQL 16 instance). Each row carries
`filename`, `replaced`, `mimeType`, `sizeBytes` and a monotonically increasing `version`. Uploads
and resets only rewrite these columns of an existing row — inserts into the table happen in the
migration alone, so the number of slots can never grow.

**Storage: a named volume, not the image and not the static web root.** Admin uploads are written
by the backend into `BACKGROUND_ASSET_DIR` (default `/app/data/backgrounds`), which both
`docker-compose.yml` and `docker-compose.portainer.yml` mount as the named volume
`background-assets`. A container rebuild or image update recreates the container, not the volume,
so stored images persist. The directory is not part of any static web root; the only way to read
a stored file back is the API route.

**Two accepted upload shapes (Fastify is not automatically multipart).** `@fastify/multipart` is
explicitly registered in `app.ts`. `PUT /api/admin/backgrounds/:id/image` accepts exactly:

1. a **raw image body** with `Content-Type: image/png|image/jpeg|image/webp`
   (parsed by a dedicated content-type parser, size-capped by the route `bodyLimit`), or
2. a **single-field `multipart/form-data`** body with one `file` part (limit: one file, one
   field, `fileSize` clamped to the configured maximum).

Anything else — unknown content types, missing/wrong field, JSON, an empty body — is rejected with
415/400. Every accepted file is validated by magic bytes, not by name or header (PNG/JPEG/WebP
signatures, minimum size, maximum pixel dimensions), and is replaced atomically (write temp file
in the same directory, `rename` over the slot file, retire the previous one).

**Serving: versioned URL per slot, immutable cache.** The public manifest
(`GET /api/backgrounds`) and the admin listing resolve each slot to a URL: the static file path
for a shipped image, or `/api/backgrounds/:id/image?v=<version>` for a replaced one. Every
upload or reset bumps the version, so the URL changes and `Cache-Control: public, max-age=31536000,
immutable` (plus an `ETag` of `bg-<id>-v<n>`) cannot serve a stale image. A client that is still
on the previous version simply requests the new URL from the fresh manifest; an unversioned
request always answers with the current bytes. Open host, beamer and player pages re-read the
manifest when the engine announces the change (Socket.IO `background` event), so they pick up the
new image without a reload.

`backgroundPath(id, overrides)` in `packages/shared` remains the single reference for every image
path: manual selection, random selection and the carousel all go through it and keep working
unchanged — the override merely substitutes the URL of a replaced slot.

## Alternatives considered

- **Bake uploads into a rebuilt frontend image.** Rejected: an image rebuild for every image
  change, and the frontend container still only ships its baked static files.
- **Store files inside the static web root.** Rejected (ADR 0006): uploads would become publicly
  reachable by arbitrary file names, and an image rebuild would delete them.
- **Object storage (S3) per deployment.** Deferred: one volume is the simplest storage that
  survives rebuilds; the write path is isolated, so a store interface can be swapped later.
- **URL-less serving with cache-busting headers.** Rejected: `no-cache` on a full-page background
  would refetch megabytes on every announcement; versioned URLs keep the cache immutable and
  precise.

## Consequences

- The `backgrounds` table and the catalogue must stay in lock-step: a catalogue change ships with
  a migration that reseeds the ten rows (tests restore the seed via `resetBackgrounds`).
- An admin can make an image *unavailable* by replacing it, but never change the selection model;
  a reset restores the shipped file.
- The volume is the one piece of user content that outlives the container; backups of
  `background-assets` are part of a data backup, and `db-data` already carries the references.
- The upload limit is bounded by the config clamp (64 KiB…32 MiB, default 8 MiB), so a typo in a
  deployment cannot disable the limit.
