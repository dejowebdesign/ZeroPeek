/**
 * Interface language runtime (Phase 6.16).
 *
 * One small module, no framework and no build step. Every surface renders in the
 * language of the account signed in **there**, which is the whole reason this is
 * per surface rather than global:
 *
 *   - a player's choice is read from the player session and applies to the
 *     player surfaces only;
 *   - a host's choice is read from the host session and applies to the host and
 *     admin surfaces;
 *   - a guest (no account yet) gets the default.
 *
 * Nothing here writes to a shared channel, so one participant switching to
 * English can never change the beamer, the host screen or another player's
 * screen. The server is the authority: `setLanguage()` resolves to the value the
 * server stored, and `apply()` only ever holds what the server reported.
 *
 * The active language is a module-level value with a subscriber list, so a page
 * can re-render its own text after a change without a reload. `de` is the
 * default for anything missing or unrecognised.
 */

import { DEFAULT_LANGUAGE, normaliseLanguage, type Language } from '@zeropeek/shared';

import { MESSAGES, type MessageKey } from './messages.js';

/** Values allowed in a `{placeholder}` slot. Numbers are formatted as given. */
export type MessageParams = Record<string, string | number>;

/** A function that renders one message. */
export type Translator = (key: MessageKey, params?: MessageParams) => string;

let active: Language = DEFAULT_LANGUAGE;
const listeners = new Set<(language: Language) => void>();

/** The language currently applied to this surface. */
export function currentLanguage(): Language {
  return active;
}

/**
 * Apply a language to this surface and notify listeners.
 *
 * Coerced, never thrown on: a surface that receives an unexpected value (an old
 * cached response, a hand-edited reply) renders in the default instead of
 * breaking. Returns the language actually applied.
 */
export function apply(language: unknown): Language {
  const next = normaliseLanguage(language);
  // Mirrored on `<html lang>` so assistive tech and the browser's own features
  // (hyphenation, spell-check, quote marks) follow the interface language. Done
  // before the no-change check: the very first call is usually the default, and
  // the document then still carries the markup's own value.
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  if (next === active) return active;
  active = next;
  for (const listener of listeners) listener(next);
  return active;
}

/** Subscribe to language changes. Returns an unsubscribe function. */
export function onLanguageChange(listener: (language: Language) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Fill `{name}` placeholders.
 *
 * A placeholder with no value is left as written rather than replaced with
 * "undefined": a missing translation parameter should be visible in review, not
 * silently printed as a bug into the interface.
 */
function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    // Counted values arrive pre-formatted, so `0` is a real value here.
    return value === undefined ? match : String(value);
  });
}

/**
 * Translate one key in the active language.
 *
 * A key missing from the active language falls back to the default language and
 * then to the key itself, so a half-finished translation degrades to German
 * rather than to an empty element.
 */
export function t(key: MessageKey, params?: MessageParams): string {
  const table = MESSAGES[active];
  const template = table[key] ?? MESSAGES[DEFAULT_LANGUAGE][key] ?? key;
  return interpolate(template, params);
}

/**
 * A translator bound to the active language at call time.
 *
 * Pages that rebuild a region after a language change call `t()` again inside
 * the rebuild; nothing caches a translated string across a change.
 */
export const translator: Translator = t;

/**
 * English/German plural selection.
 *
 * Both languages pluralise with two forms, but the boundary differs in how it is
 * written, so the caller supplies both: `plural(n, '{n} player', '{n} players')`.
 * German callers pass the German forms. Using a single `s` suffix would produce
 * "1 player(s)" in neither language.
 */
export function plural(count: number, one: string, many: string, params?: MessageParams): string {
  return interpolate(count === 1 ? one : many, { ...params, n: count });
}
