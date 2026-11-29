/**
 * Player settings (Phase 6.16).
 *
 * A standalone page (`settings.html`) behind the player session. It owns exactly
 * two things today and nothing else:
 *
 *   - **Language.** German is the default, English is the second language. The
 *     choice is saved on the *account* through `PUT /api/profile/language`, so it
 *     survives a reload and follows the player to another device — and, crucially,
 *     it is scoped to this player. Nothing here touches the host surface, the
 *     beamer or another player's screen: those read their own session.
 *   - **Calm star effects.** The existing local preference, moved out of the
 *     login form into a permanent home. It stays browser-local on purpose: it is
 *     a comfort setting for *this* screen, not an account fact.
 *
 * A guest has no account, so the language picker is shown disabled with an honest
 * explanation rather than hidden — the setting exists, it simply cannot be saved
 * without an account. The calm switch keeps working for a guest, because it never
 * leaves the browser.
 */

import type { Language } from '@zeropeek/shared';
import { LANGUAGES, LANGUAGE_NAMES } from '@zeropeek/shared';

import { ApiError, get, put, setCsrfToken } from '../api.js';
import { el, render } from '../dom.js';
import { apply, currentLanguage, onLanguageChange, t } from '../i18n.js';
import { appShell } from '../navigation.js';
import { isCalm, setCalm } from '../starfield.js';
import { startStarfield } from '../starfieldLayer.js';
import { button, field, notice, setBusy, skeleton, toast } from '../ui.js';

interface PlayerMeResponse {
  user: { id: string; username: string; role: string; language?: Language } | null;
  csrfToken?: string;
}

const appElement = document.getElementById('app');
if (!appElement) throw new Error('ZeroPeek: the #app element is missing.');
const app: HTMLElement = appElement;

/** Where the player returns to. */
const HOME_URL = './';

/** One glass card. The page uses the existing `.card` rule, no new styling. */
function card(children: Node[]): HTMLElement {
  return el('section', { class: 'card settings__card' }, ...children);
}

/** The page's own shell, rebuilt after a language change. */
function shell(children: Node[]): HTMLElement {
  return appShell({
    role: 'player',
    active: 'settings',
    title: t('settings.title'),
    actions: [
      el('a', { class: 'btn btn-secondary btn-sm', href: HOME_URL }, t('profile.backToGame')),
    ],
    children,
  });
}

/**
 * The language picker.
 *
 * A `select` rather than radio buttons: two options, both with a long native name,
 * and the control is identical at every width. The visible names are written in
 * their own language (`Deutsch`, `English`) so a player who mis-set the interface
 * can always find their way back.
 */
function languageCard(signedIn: boolean): HTMLElement {
  const selected = currentLanguage();
  const select = el(
    'select',
    { class: 'input', id: 'language', ...(signedIn ? {} : { disabled: true }) },
    ...LANGUAGES.map((language: Language) =>
      el(
        'option',
        { value: language, ...(language === selected ? { selected: true } : {}) },
        LANGUAGE_NAMES[language],
      ),
    ),
  );

  const feedback = el('div');

  const save = button(t('common.save'), {
    variant: 'primary',
    type: 'button',
    ...(signedIn ? {} : { disabled: true }),
  });

  save.addEventListener('click', async () => {
    const language = select.value as Language;
    setBusy(save, true);
    feedback.replaceChildren();
    try {
      const result = await put<{ language: Language }>('/api/profile/language', { language });
      // The applied value is the one the server stored, never the local guess:
      // the server is the authority on the account's language.
      apply(result.language);
      repaint();
      toast(t('common.languageSaved'), 'success');
    } catch (error) {
      feedback.replaceChildren(notice(t('error.generic'), 'error'));
      feedback.append(el('p', { class: 'muted' }, String((error as Error).message ?? '')));
    } finally {
      setBusy(save, false);
    }
  });

  return card([
    el('h2', { class: 'profile__section-title' }, t('common.language')),
    el('p', { class: 'muted' }, signedIn ? t('common.languageHint') : t('settings.guestHint')),
    field(t('common.language'), select, signedIn ? t('common.languageHint') : undefined),
    feedback,
    el('div', { class: 'form-actions' }, save),
  ]);
}

/**
 * The appearance card: the existing "calm the star effects" switch.
 *
 * The same preference the login form offered (`zeropeek.calm`), so turning it on
 * here also quiets the sign-in screen — one setting, one storage key, no second
 * mechanism.
 */
function appearanceCard(): HTMLElement {
  const input = el('input', {
    type: 'checkbox',
    id: 'calm',
    ...(isCalm() ? { checked: true } : {}),
  });

  input.addEventListener('change', () => {
    // Saved immediately: there is no "apply" for a screen-comfort switch, and the
    // preference only ever lives in this browser.
    setCalm(input.checked);
    toast(t('common.saved'), 'success');
  });

  return card([
    el('h2', { class: 'profile__section-title' }, t('settings.appearance')),
    el(
      'label',
      { class: 'field field--inline', for: 'calm' },
      input,
      el('span', { class: 'field__label' }, t('settings.calm')),
    ),
    el('p', { class: 'field__hint muted' }, t('settings.calmHint')),
  ]);
}

/** The current view state, so `repaint` needs no arguments. */
let signedIn = false;

/** Rebuild the page in the active language. */
function repaint(): void {
  render(
    app,
    shell([
      el(
        'div',
        { class: 'settings__grid' },
        languageCard(signedIn),
        appearanceCard(),
        signedIn
          ? null
          : card([
              el('h2', { class: 'profile__section-title' }, t('settings.guestTitle')),
              el('p', { class: 'muted' }, t('settings.guestHint')),
              el(
                'div',
                { class: 'form-actions' },
                el('a', { class: 'btn btn-primary', href: './auth.html' }, t('common.signIn')),
              ),
            ]),
      ),
    ]),
  );
}

/**
 * Boot: read the player session, then render.
 *
 * A guest is not a failure: the page renders with the language picker disabled
 * and the calm switch usable. Only an unexpected error replaces the page with a
 * notice — a 401 here simply means "no account", which is a valid state.
 */
async function boot(): Promise<void> {
  render(app, shell([skeleton('card')]));

  try {
    const me = await get<PlayerMeResponse>('/api/player-auth/me');
    if (me.csrfToken) setCsrfToken(me.csrfToken);
    if (me.user) {
      signedIn = true;
      // The account's stored language is what this surface renders in. A guest has
      // no account, so the call falls through to the product default and still
      // mirrors it on `<html lang>`.
      apply(me.user.language);
    } else {
      apply(undefined);
    }
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) {
      render(app, shell([notice(t('error.generic'), 'error')]));
      return;
    }
  }

  repaint();
}

// Re-render on a language change so the page's own text follows the new value
// immediately, without a reload.
onLanguageChange(() => repaint());

startStarfield('player');

void boot();
