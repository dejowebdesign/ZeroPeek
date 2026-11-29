/**
 * Language contract shared by the backend and the frontend (Phase 6.16).
 *
 * German is the product default: a value that is missing, unknown or written by
 * an older build is read as `de` rather than as an error, so a new column can be
 * added without backfilling or breaking an existing account.
 *
 * The language is a **per-account** preference. It is deliberately not part of a
 * game, a snapshot or the socket contract: one player choosing English must
 * never change the host surface, the beamer or another player's screen. Each
 * surface reads only the account that is signed in *there*, and guests fall back
 * to the default.
 */

/** A supported interface language. */
export type Language = 'de' | 'en';

/** Every supported language, in the order a picker shows them. */
export const LANGUAGES: readonly Language[] = ['de', 'en'];

/** The product default. */
export const DEFAULT_LANGUAGE: Language = 'de';

/** Human-readable name of a language, written in that language. */
export const LANGUAGE_NAMES: Readonly<Record<Language, string>> = {
  de: 'Deutsch',
  en: 'English',
};

/** Whether a value is a supported language. */
export function isLanguage(value: unknown): value is Language {
  return value === 'de' || value === 'en';
}

/**
 * Coerce any stored or submitted value to a supported language. Anything
 * unrecognised becomes the default, never `undefined`, so a caller never has to
 * guard the result.
 */
export function normaliseLanguage(value: unknown): Language {
  return isLanguage(value) ? value : DEFAULT_LANGUAGE;
}
