/**
 * Language contract (Phase 6.16).
 *
 * The point of these tests is that the contract never throws and never leaks an
 * unsupported value: every caller — the session resolver, the API serializer,
 * the client's `apply()` — relies on getting `de` or `en` back, so a value from
 * an older build or a hand-edited request can never reach a surface.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LANGUAGE,
  isLanguage,
  LANGUAGE_NAMES,
  LANGUAGES,
  normaliseLanguage,
} from './language.js';

describe('supported languages', () => {
  it('offers German first and English second', () => {
    expect(LANGUAGES).toEqual(['de', 'en']);
  });

  it('defaults to German', () => {
    expect(DEFAULT_LANGUAGE).toBe('de');
  });

  it('names each language in that language', () => {
    expect(LANGUAGE_NAMES.de).toBe('Deutsch');
    expect(LANGUAGE_NAMES.en).toBe('English');
  });

  it('has a name for every supported language and no extras', () => {
    expect(Object.keys(LANGUAGE_NAMES).sort()).toEqual([...LANGUAGES].sort());
  });
});

describe('isLanguage()', () => {
  it('accepts exactly the supported values', () => {
    expect(isLanguage('de')).toBe(true);
    expect(isLanguage('en')).toBe(true);
  });

  it('rejects everything else, including case variants', () => {
    for (const value of [
      'EN',
      'De',
      'en-US',
      'de_DE',
      '',
      ' ',
      'fr',
      0,
      1,
      true,
      null,
      undefined,
    ]) {
      expect(isLanguage(value), `${String(value)} must not pass`).toBe(false);
    }
  });
});

describe('normaliseLanguage()', () => {
  it('keeps a supported value as given', () => {
    expect(normaliseLanguage('de')).toBe('de');
    expect(normaliseLanguage('en')).toBe('en');
  });

  it('falls back to the default for anything else', () => {
    for (const value of ['EN', 'fr', '', null, undefined, 3, {}, []]) {
      expect(normaliseLanguage(value)).toBe(DEFAULT_LANGUAGE);
    }
  });

  it('returns a language for every input, never undefined', () => {
    for (const value of [null, undefined, 'x', 42]) {
      expect(LANGUAGES).toContain(normaliseLanguage(value));
    }
  });
});
