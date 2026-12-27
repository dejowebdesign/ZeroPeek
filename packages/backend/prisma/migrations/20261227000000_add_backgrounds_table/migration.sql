-- Phase 6.17 – background image management.
--
-- Adds one row per *fixed* background slot. The ids are the catalogue ids from
-- `packages/shared/src/backgrounds.ts`, the single source of truth for the ten
-- supplied images, and they are the very values every existing game already
-- keeps in `games.background_id`. Seeding them here preserves the mapping a
-- running round relies on exactly: an id keeps naming the same slot, only the
-- image behind it can ever change.
--
-- The set is seeded, not grown. No later migration and no request path adds or
-- removes a slot, so the number of selectable backgrounds stays at ten.
--
-- Additive only: no existing table, column, index or constraint is touched.
-- `updated_at` carries a column default so the seeded rows are valid without a
-- backfill; from then on Prisma maintains it (`@updatedAt`).

CREATE TABLE "backgrounds" (
    "id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "replaced" BOOLEAN NOT NULL DEFAULT false,
    "mime_type" TEXT NOT NULL DEFAULT 'image/webp',
    "size_bytes" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "backgrounds_pkey" PRIMARY KEY ("id")
);

-- A file name belongs to exactly one slot, so one upload can never occupy two
-- slots and the count can never drift.
CREATE UNIQUE INDEX "backgrounds_filename_key" ON "backgrounds"("filename");
-- The admin grid and the public listing always read the slots in order.
CREATE INDEX "backgrounds_order_idx" ON "backgrounds"("order");

-- The ten supplied slots, in delivery order, each pointing at its shipped file.
INSERT INTO "backgrounds" ("id", "filename", "order") VALUES
  ('palmen_tron_background', 'zeropeek_palmen_tron_background.webp', 0),
  ('synthwave_bruecke_zwei_berge', 'zeropeek_synthwave_bruecke_zwei_berge.webp', 1),
  ('synthwave_forschungsstation_muted', 'zeropeek_synthwave_forschungsstation_muted.webp', 2),
  ('synthwave_lagerhalle_minimal', 'zeropeek_synthwave_lagerhalle_minimal.webp', 3),
  ('synthwave_megacity_detail', 'zeropeek_synthwave_megacity_detail.webp', 4),
  ('synthwave_raumstation_ohne_boden', 'zeropeek_synthwave_raumstation_ohne_boden.webp', 5),
  ('synthwave_skyline', 'zeropeek_synthwave_skyline.webp', 6),
  ('synthwave_unterwasser_v3', 'zeropeek_synthwave_unterwasser_v3.webp', 7),
  ('synthwave_weltraum', 'zeropeek_synthwave_weltraum.webp', 8),
  ('synthwave_wueste', 'zeropeek_synthwave_wueste.webp', 9);
