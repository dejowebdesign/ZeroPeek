-- Phase 6.16 – per-account interface language.
--
-- Purely additive: one column with a default, so every existing row is valid
-- without a backfill and no other table, column or constraint is touched.
-- German is the product default; the value is read through
-- `normaliseLanguage()` on the server, so an unexpected value can never surface
-- as an unsupported language.

ALTER TABLE "users" ADD COLUMN "language" TEXT NOT NULL DEFAULT 'de';
