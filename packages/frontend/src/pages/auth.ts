/**
 * Auth surface: sign in, register and confirm an e-mail (Phase 6.3), plus the
 * self-service password reset (Phase 6.20).
 *
 * A single, standalone page (auth.html) over the animated starfield. It offers
 * the *optional* player registration next to the ordinary sign in; it never
 * blocks joining a game as a guest, which lives on the player surface. The
 * forgot/reset screens reuse the same card and controls – there is deliberately
 * no second auth surface.
 *
 * The forms are built through `el`, so dynamic text is always `textContent` and
 * the page stays compatible with the strict CSP. Validation runs twice: the
 * shared rules give inline feedback here, and the server validates again on
 * every write (the browser is never trusted).
 */

import {
  PASSWORD_MIN_LENGTH,
  passwordStrength,
  validatePassword,
  validateRegistration,
  type ValidationIssue,
} from '@zeropeek/shared';

import { ApiError, get, post, setCsrfToken } from '../api.js';
import { el, render } from '../dom.js';
import { t } from '../i18n.js';
import { isCalm, setCalm, starfield } from '../starfield.js';
import { startStarfield } from '../starfieldLayer.js';
import { brand, button, errorText, field, notice, setBusy } from '../ui.js';

const appElement = document.getElementById('app');
if (!appElement) throw new Error('ZeroPeek: the #app element is missing.');
const app: HTMLElement = appElement;

interface SessionUser {
  id: string;
  username: string;
  role: string;
}

/** Where a signed-in account lands, by role. */
function homeFor(role: string): string {
  // Staff land on the host console; a player lands on their own profile, which
  // is the page that reads the player session (Phase 6.6.3). The lobby stays one
  // click away from the profile, so a player can still join a game.
  return role === 'ADMIN' || role === 'TRAINER' ? './host.html' : './profile.html';
}

/** The calm-effects switch, shared by every auth screen. */
function calmToggle(): HTMLElement {
  const input = el('input', { type: 'checkbox', id: 'calm' });
  input.checked = isCalm();
  input.addEventListener('change', () => {
    setCalm(input.checked);
    // Swap the field in place instead of re-rendering, so any text the user has
    // already typed into the form is preserved.
    const current = document.querySelector('.starfield');
    if (current) current.replaceWith(starfield());
    // The canvas reads the same preference: restart it so the new pace applies
    // immediately instead of on the next page load.
    startStarfield('player');
  });
  return el(
    'label',
    { class: 'auth__note', for: 'calm' },
    input,
    el('span', null, t('settings.calm')),
  );
}

/** The outer frame: starfield + a single glass card. */
function authFrame(card: HTMLElement, opts: { wide?: boolean } = {}): HTMLElement {
  return el(
    'div',
    { class: 'auth' },
    starfield(),
    el('div', { class: `auth__card${opts.wide ? ' auth__card--wide' : ''}` }, card),
  );
}

/** Field-level error lookup from a validation issue list. */
function issueFor(issues: ValidationIssue[], path: string): string | undefined {
  return issues.find((issue) => issue.path === path)?.message;
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

/** Sign in with an existing account. */
function showSignIn(message?: string): void {
  const username = el('input', { class: 'input', autocomplete: 'username' });
  const password = el('input', {
    class: 'input',
    type: 'password',
    autocomplete: 'current-password',
  });
  const feedback = el('div');
  const submit = button(t('common.signIn'), {
    variant: 'primary',
    type: 'submit',
  });

  const form = el(
    'form',
    {
      class: 'auth__form',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        feedback.replaceChildren();
        setBusy(submit, true);
        try {
          const result = await post<{ user: SessionUser; csrfToken?: string }>('/api/auth/login', {
            username: username.value.trim(),
            password: password.value,
          });
          if (result.csrfToken) setCsrfToken(result.csrfToken);
          location.assign(homeFor(result.user.role));
        } catch (error) {
          if (error instanceof ApiError && error.code === 'email_unverified') {
            feedback.replaceChildren(unverifiedNotice(username.value.trim()));
          } else {
            feedback.replaceChildren(notice(errorText(error), 'error'));
          }
        } finally {
          setBusy(submit, false);
        }
      },
    },
    field(t('common.username'), username),
    field(t('common.password'), password),
    message ? notice(message, 'info') : null,
    feedback,
    el('div', { class: 'auth__actions' }, submit),
  );

  renderRoot(
    authFrame(
      el(
        'div',
        null,
        brand(),
        el(
          'div',
          { class: 'auth__tabs', role: 'tablist' },
          tab(t('common.signIn'), true, 'signin'),
          tab(t('common.register'), false, 'register'),
        ),
        el('h1', { class: 'auth__title' }, t('common.signIn')),
        el('p', { class: 'auth__subtitle muted' }, t('auth.signInHint')),
        form,
        el(
          'div',
          { class: 'auth__forgot' },
          linkButton(t('auth.forgotPassword'), () => showForgot()),
        ),
        el(
          'div',
          { class: 'auth__alt' },
          el('span', { class: 'muted' }, t('auth.justHereToPlay')),
          linkButton(t('auth.joinInstead'), () => location.assign('./')),
        ),
        calmToggle(),
      ),
    ),
  );
  username.focus();
}

/** A one-line "confirm your e-mail" notice with a resend action. */
function unverifiedNotice(email: string): HTMLElement {
  const resend = linkButton(t('auth.resendLink'), async () => {
    try {
      await post('/api/auth/resend', { email });
      resend.replaceWith(notice(t('auth.resendHint'), 'success'));
    } catch (error) {
      resend.replaceWith(notice(errorText(error), 'error'));
    }
  });
  return el(
    'div',
    null,
    notice(t('auth.confirmEmailFirst'), 'error'),
    el('p', { class: 'auth__note' }, resend),
  );
}

/** Register a new player account. */
function showRegister(): void {
  const username = el('input', { class: 'input', autocomplete: 'username' });
  const email = el('input', { class: 'input', type: 'email', autocomplete: 'email' });
  const password = el('input', {
    class: 'input',
    type: 'password',
    autocomplete: 'new-password',
  });

  const strengthBars = [0, 1, 2, 3].map(() => el('span', { class: 'auth__strength-bar' }));
  const strength = el('div', { class: 'auth__strength', 'aria-hidden': 'true' }, ...strengthBars);
  password.addEventListener('input', () => {
    const score = passwordStrength(password.value);
    strengthBars.forEach((bar, index) =>
      bar.classList.toggle('auth__strength-bar--on', index < score),
    );
  });

  const feedback = el('div');
  const submit = button(t('common.createAccount'), { variant: 'primary', type: 'submit' });

  const form = el(
    'form',
    {
      class: 'auth__form',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        feedback.replaceChildren();

        // Client-side check for fast feedback; the server checks again.
        const issues = validateRegistration({
          username: username.value,
          email: email.value,
          password: password.value,
        });
        if (issues.length > 0) {
          feedback.replaceChildren(notice(issues[0]!.message, 'error'));
          return;
        }

        setBusy(submit, true);
        try {
          const result = await post<{ verificationSent: boolean }>('/api/auth/register', {
            username: username.value.trim(),
            email: email.value.trim(),
            password: password.value,
          });
          showRegistered(email.value.trim(), result.verificationSent);
        } catch (error) {
          if (error instanceof ApiError && error.issues?.length) {
            feedback.replaceChildren(notice(error.issues[0]!.message, 'error'));
          } else {
            feedback.replaceChildren(notice(errorText(error), 'error'));
          }
        } finally {
          setBusy(submit, false);
        }
      },
    },
    field(t('common.displayName'), username, t('auth.usernameHint')),
    field(t('common.email'), email, t('auth.emailHint')),
    field(t('common.password'), password, `${PASSWORD_MIN_LENGTH}+`),
    strength,
    feedback,
    el('div', { class: 'auth__actions' }, submit),
  );

  renderRoot(
    authFrame(
      el(
        'div',
        null,
        brand(),
        el(
          'div',
          { class: 'auth__tabs', role: 'tablist' },
          tab(t('common.signIn'), false, 'signin'),
          tab(t('common.register'), true, 'register'),
        ),
        el('h1', { class: 'auth__title' }, t('auth.createAccountTitle')),
        el('p', { class: 'auth__subtitle muted' }, t('auth.createAccountHint')),
        // Phase 6.8.1: a player account is a separate identity from a host
        // sign-in, so this always holds and reassures a host registering a
        // player account in the same browser.
        el('p', { class: 'auth__note' }, t('auth.separateAccount')),
        form,
        el(
          'div',
          { class: 'auth__alt' },
          el('span', { class: 'muted' }, t('auth.alreadyHaveAccount')),
          linkButton(t('common.signIn'), () => showSignIn()),
        ),
        calmToggle(),
      ),
    ),
  );
  username.focus();
}

/** After a successful registration: tell the user to confirm their e-mail. */
function showRegistered(email: string, mailSent: boolean): void {
  renderRoot(
    authFrame(
      el(
        'div',
        null,
        brand(),
        el('div', { class: 'auth__icon auth__icon--ok' }, '✉'),
        el('h1', { class: 'auth__title' }, t('auth.checkInbox')),
        el(
          'p',
          { class: 'auth__subtitle muted' },
          mailSent
            ? `We sent a confirmation link to ${email}. Open it to activate your account.`
            : `Your account was created, but the confirmation e-mail could not be sent yet. Ask an administrator to enable mail, then request a new link.`,
        ),
        el(
          'div',
          { class: 'auth__actions' },
          button(t('auth.backToSignIn'), { variant: 'secondary', onClick: () => showSignIn() }),
        ),
        el(
          'div',
          { class: 'auth__alt' },
          el('span', { class: 'muted' }, t('auth.nothingArrived')),
          linkButton(t('auth.sendAgain'), async () => {
            await post('/api/auth/resend', { email }).catch(() => undefined);
            showSignIn(t('auth.resendHint'));
          }),
        ),
        calmToggle(),
      ),
    ),
  );
}

/**
 * "Forgot your password?" – enter an e-mail address (Phase 6.20). The neutral
 * success notice never reveals whether an account exists.
 */
function showForgot(): void {
  const email = el('input', { class: 'input', type: 'email', autocomplete: 'email' });
  const feedback = el('div');
  const submit = button(t('common.send'), { variant: 'primary', type: 'submit' });

  const form = el(
    'form',
    {
      class: 'auth__form',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        feedback.replaceChildren();
        if (email.value.trim().length === 0) {
          feedback.replaceChildren(notice(t('auth.forgotHint'), 'error'));
          return;
        }
        setBusy(submit, true);
        try {
          await post('/api/auth/forgot-password', { email: email.value.trim() });
          showForgotSent();
        } catch (error) {
          feedback.replaceChildren(notice(errorText(error), 'error'));
          setBusy(submit, false);
        }
      },
    },
    field(t('common.email'), email, t('auth.emailHint')),
    feedback,
    el('div', { class: 'auth__actions' }, submit),
  );

  renderRoot(
    authFrame(
      el(
        'div',
        null,
        brand(),
        el('h1', { class: 'auth__title' }, t('auth.forgotTitle')),
        el('p', { class: 'auth__subtitle muted' }, t('auth.forgotHint')),
        form,
        el(
          'div',
          { class: 'auth__alt' },
          el('span', { class: 'muted' }, t('auth.alreadyHaveAccount')),
          linkButton(t('common.signIn'), () => showSignIn()),
        ),
        calmToggle(),
      ),
    ),
  );
  email.focus();
}

/** The neutral "request received" notice shown after a `forgot-password` call. */
function showForgotSent(): void {
  renderRoot(
    authFrame(
      el(
        'div',
        null,
        brand(),
        el('div', { class: 'auth__icon auth__icon--ok' }, '✉'),
        el('h1', { class: 'auth__title' }, t('auth.checkInbox')),
        el('p', { class: 'auth__subtitle muted' }, t('auth.resetSent')),
        el(
          'div',
          { class: 'auth__actions' },
          button(t('auth.backToSignIn'), { variant: 'secondary', onClick: () => showSignIn() }),
        ),
        calmToggle(),
      ),
    ),
  );
}

/**
 * The `#reset=<token>` view: choose a new password (Phase 6.20).
 *
 * The token is only ever POSTed back to the server – it is never shown, and
 * never logged. The shared registration rules give fast client-side feedback;
 * the server validates again and answers with the same wording.
 */
function showReset(token: string): void {
  const password = el('input', {
    class: 'input',
    type: 'password',
    autocomplete: 'new-password',
  });
  const confirm = el('input', {
    class: 'input',
    type: 'password',
    autocomplete: 'new-password',
  });
  const feedback = el('div');
  const submit = button(t('common.save'), { variant: 'primary', type: 'submit' });

  const form = el(
    'form',
    {
      class: 'auth__form',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        feedback.replaceChildren();
        if (password.value.length === 0) return;
        if (password.value !== confirm.value) {
          feedback.replaceChildren(notice(t('auth.passwordsMismatch'), 'error'));
          return;
        }
        const issues = validatePassword(password.value);
        if (issues.length > 0) {
          feedback.replaceChildren(notice(issues[0]!.message, 'error'));
          return;
        }
        setBusy(submit, true);
        try {
          await post('/api/auth/reset-password', { token, password: password.value });
          // The token is single-use and the link must not be replayed from the
          // address bar: clear the hash before showing the success screen.
          history.replaceState(null, '', location.pathname + location.search);
          showResetSuccess();
        } catch (error) {
          if (error instanceof ApiError && error.issues?.length) {
            feedback.replaceChildren(notice(error.issues[0]!.message, 'error'));
          } else {
            feedback.replaceChildren(notice(errorText(error), 'error'));
          }
          setBusy(submit, false);
        }
      },
    },
    field(t('auth.newPassword'), password),
    field(t('auth.confirmNewPassword'), confirm),
    feedback,
    el('div', { class: 'auth__actions' }, submit),
  );

  renderRoot(
    authFrame(
      el(
        'div',
        null,
        brand(),
        el('h1', { class: 'auth__title' }, t('auth.resetTitle')),
        el('p', { class: 'auth__subtitle muted' }, t('auth.resetHint')),
        form,
        el(
          'div',
          { class: 'auth__alt' },
          el('span', { class: 'muted' }, t('auth.alreadyHaveAccount')),
          linkButton(t('common.signIn'), () => showSignIn()),
        ),
        calmToggle(),
      ),
    ),
  );
  password.focus();
}

/** The success screen after a completed reset; all old sessions are gone. */
function showResetSuccess(): void {
  renderRoot(
    authFrame(
      el(
        'div',
        null,
        brand(),
        el('div', { class: 'auth__icon auth__icon--ok' }, '✓'),
        el('h1', { class: 'auth__title' }, t('auth.resetSuccess')),
        el('p', { class: 'auth__subtitle muted' }, t('auth.resetSuccessHint')),
        el(
          'div',
          { class: 'auth__actions' },
          button(t('common.signIn'), { variant: 'primary', onClick: () => showSignIn() }),
        ),
        calmToggle(),
      ),
    ),
  );
}

/** Confirm an address from `#verify=<token>`. */
async function showVerify(token: string): Promise<void> {
  renderRoot(
    authFrame(el('div', null, brand(), el('p', { class: 'muted' }, t('auth.confirming')))),
  );

  try {
    await post('/api/auth/verify', { token });
    renderRoot(
      authFrame(
        el(
          'div',
          null,
          brand(),
          el('div', { class: 'auth__icon auth__icon--ok' }, '✓'),
          el('h1', { class: 'auth__title' }, t('auth.accountConfirmed')),
          el('p', { class: 'auth__subtitle muted' }, t('auth.accountConfirmedHint')),
          el(
            'div',
            { class: 'auth__actions' },
            button(t('common.signIn'), { variant: 'primary', onClick: () => showSignIn() }),
          ),
          calmToggle(),
        ),
      ),
    );
  } catch (error) {
    renderRoot(
      authFrame(
        el(
          'div',
          null,
          brand(),
          el('div', { class: 'auth__icon auth__icon--warn' }, '!'),
          el('h1', { class: 'auth__title' }, t('auth.linkInvalid')),
          el('p', { class: 'auth__subtitle muted' }, errorText(error)),
          el(
            'div',
            { class: 'auth__actions' },
            button(t('auth.backToSignIn'), { variant: 'secondary', onClick: () => showSignIn() }),
          ),
          calmToggle(),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * A tab control. Clicking one switches to that screen.
 *
 * The target is an explicit argument, not derived from the label: the label is
 * translated, so comparing it to a string would break the moment the language
 * changes. The active tab is inert rather than a no-op link.
 */
function tab(label: string, active: boolean, screen: 'signin' | 'register'): HTMLElement {
  return el(
    'button',
    {
      class: 'auth__tab',
      type: 'button',
      role: 'tab',
      'aria-selected': active ? 'true' : 'false',
      ...(active ? { 'aria-disabled': 'true' } : {}),
      onclick: () => {
        if (active) return;
        if (screen === 'register') showRegister();
        else showSignIn();
      },
    },
    label,
  );
}

/** A link-styled button (renders as a real button, not an anchor). */
function linkButton(label: string, onClick: () => void): HTMLButtonElement {
  return el('button', { class: 'auth__link', type: 'button', onclick: onClick }, label);
}

/** Render the frame into the page. */
function renderRoot(node: Node): void {
  render(app, node);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/**
 * Boot: honour an explicit intent first, then a signed-in session, else show
 * the sign in.
 *
 * **Explicit intent beats the convenience redirect (Phase 6.8.1).** A `#verify=`
 * link, `#register` or `#signin` is a deliberate request, so it is served even
 * when a host is already signed in — otherwise the registration link on the
 * player surface would bounce a signed-in host to the host console and the form
 * could never be reached in the same browser. A plain page load (no hash) keeps
 * the old behaviour: a signed-in account is sent to its home.
 */
async function boot(): Promise<void> {
  const hash = location.hash;
  const verifyMatch = /^#verify=(.+)$/.exec(hash);
  if (verifyMatch) {
    await showVerify(decodeURIComponent(verifyMatch[1]!));
    return;
  }

  const resetMatch = /^#reset=(.+)$/.exec(hash);
  if (resetMatch) {
    showReset(decodeURIComponent(resetMatch[1]!));
    return;
  }

  // An explicit request for a specific screen is served regardless of any
  // existing session. `#register`/`#signin` are the two the UI links to.
  const wantsRegister = hash === '#register';
  const wantsSignIn = hash === '#signin';

  if (!wantsRegister && !wantsSignIn) {
    try {
      const me = await get<{ user: SessionUser | null }>('/api/auth/me');
      if (me.user) {
        location.assign(homeFor(me.user.role));
        return;
      }
    } catch {
      // No host session: check the player context before showing the sign-in.
    }

    // A player is signed in through `zp_player_session`, which `/api/auth/me`
    // does not read (Phase 6.6.3). Ask the player endpoint too, so an already
    // signed-in player is sent to their profile instead of being shown the form
    // again.
    try {
      const player = await get<{ user: SessionUser | null }>('/api/player-auth/me');
      if (player.user) {
        location.assign(homeFor(player.user.role));
        return;
      }
    } catch {
      // No player session either: fall through to the sign-in form.
    }
  }

  if (wantsRegister) showRegister();
  else showSignIn();
}

// The animated field for the login, registration and verify screens. The auth
// page is a single card, so it takes the lighter profile.
startStarfield('player');

void boot();
