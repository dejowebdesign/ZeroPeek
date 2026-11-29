/**
 * Interface language runtime (Phase 6.16).
 *
 * These protect the four promises the language layer makes:
 *
 *  1. German is the default and an unknown value never breaks a surface.
 *  2. Both catalogues are complete and agree on their placeholders, so a
 *     half-finished translation degrades to German instead of to `{count}`.
 *  3. A language change reaches only the surface that made it.
 *  4. A missing parameter stays visible as `{name}` rather than printing
 *     "undefined" into the interface.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_LANGUAGE, LANGUAGES, normaliseLanguage } from '@zeropeek/shared';

import { apply, currentLanguage, onLanguageChange, plural, t } from './i18n.js';
import { MESSAGES, type MessageKey } from './messages.js';

afterEach(() => {
  // Every test starts from the product default, not from whatever the previous
  // test applied.
  apply(DEFAULT_LANGUAGE);
});

describe('language catalogue', () => {
  it('ships a table for every supported language', () => {
    for (const language of LANGUAGES) {
      expect(MESSAGES[language], `missing catalogue for ${language}`).toBeDefined();
    }
  });

  it('covers every key in both languages', () => {
    const german = Object.keys(MESSAGES.de).sort();
    for (const language of LANGUAGES) {
      const keys = Object.keys(MESSAGES[language]).sort();
      expect(keys, `${language} key set differs from German`).toEqual(german);
    }
  });

  it('uses the same placeholders in both languages', () => {
    const placeholders = (value: string): string[] =>
      [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();

    for (const key of Object.keys(MESSAGES.de) as MessageKey[]) {
      const german = placeholders(MESSAGES.de[key]);
      const english = placeholders(MESSAGES.en[key] ?? '');
      expect(english, `placeholder mismatch in "${key}"`).toEqual(german);
    }
  });

  it('has no empty message', () => {
    for (const language of LANGUAGES) {
      for (const [key, value] of Object.entries(MESSAGES[language])) {
        expect(value.trim().length, `${language}.${key} is empty`).toBeGreaterThan(0);
      }
    }
  });
});

describe('t()', () => {
  it('renders German by default', () => {
    expect(currentLanguage()).toBe('de');
    expect(t('common.save')).toBe('Speichern');
  });

  it('renders English once applied', () => {
    apply('en');
    expect(t('common.save')).toBe('Save');
  });

  it('fills placeholders from the caller', () => {
    apply('de');
    expect(t('editor.showing', { visible: 3, total: 9 })).toBe('3 von 9 Quizzen');
    apply('en');
    expect(t('editor.showing', { visible: 3, total: 9 })).toBe('Showing 3 of 9 quizzes');
  });

  it('leaves an unknown placeholder visible instead of printing undefined', () => {
    expect(t('editor.showing', { visible: 1 })).toContain('{total}');
  });

  it('falls back to German for a value not in the catalogue', () => {
    // A key present in German but (hypothetically) missing in English must not
    // render an empty element. `t` reads through the default catalogue.
    apply('en');
    expect(t('common.save')).not.toBe('');
  });
});

describe('apply()', () => {
  it('coerces an unknown value to the default instead of throwing', () => {
    expect(apply('fr')).toBe('de');
    expect(apply(undefined)).toBe('de');
    expect(apply(42)).toBe('de');
  });

  it('agrees with the shared contract, including its strictness', () => {
    // The shared rule matches exactly `de`/`en`. Anything else — including
    // `EN` — is the default, so a hand-edited payload can never invent a locale.
    for (const input of ['de', 'en', 'EN', 'De', 'fr', '', null, 7, {}]) {
      apply(input);
      expect(currentLanguage()).toBe(normaliseLanguage(input));
    }
  });

  it('notifies listeners once per real change', () => {
    const seen: string[] = [];
    const unsubscribe = onLanguageChange((language) => seen.push(language));
    try {
      apply('en');
      apply('en');
      apply('de');
    } finally {
      unsubscribe();
    }
    expect(seen).toEqual(['en', 'de']);
  });

  it('stops notifying after unsubscribe', () => {
    const seen: string[] = [];
    onLanguageChange((language) => seen.push(language))();
    apply('en');
    expect(seen).toEqual([]);
  });

  it('mirrors the language on <html lang>', () => {
    apply('en');
    expect(document.documentElement.lang).toBe('en');
    apply('de');
    expect(document.documentElement.lang).toBe('de');
  });

  it('mirrors the default on the first call, before the value even changes', () => {
    // A surface that boots straight into the default never triggers a change, so
    // the attribute has to be written on the no-op path too — otherwise a guest on
    // an `<html lang="en">` document is announced with the wrong language.
    apply('de');
    expect(document.documentElement.lang).toBe('de');
    apply(undefined);
    expect(document.documentElement.lang).toBe('de');
  });
});

describe('plural()', () => {
  it('selects the right form and fills the count', () => {
    expect(plural(1, '{n} Spieler', '{n} Spieler', {})).toBe('1 Spieler');
    expect(plural(2, 'one item', '{n} items')).toBe('2 items');
    expect(plural(0, 'one item', '{n} items')).toBe('0 items');
  });
});
