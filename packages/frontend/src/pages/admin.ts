/**
 * Administration surface: user management (Module E).
 *
 * The page is guarded by the session cookie, exactly like the editor: it reads
 * `/api/auth/me` first, redirects non-administrators to the host page, and
 * bootstraps the CSRF token before any write. Everything here is rendered
 * through `el`, so no user data ever reaches `innerHTML`.
 *
 * The rules that protect an installation from locking itself out (the last
 * administrator cannot be disabled or demoted, an admin cannot demote or
 * disable themselves) live on the server. The UI mirrors them by disabling the
 * corresponding control, but the server stays the authority.
 */

import {
  PASSWORD_MIN_LENGTH,
  USERNAME_MIN_LENGTH,
  LANGUAGES,
  LANGUAGE_NAMES,
  validatePassword,
  validateUsername,
  type Language,
  type ValidationIssue,
} from '@zeropeek/shared';

import { get, post, put, del, putForm, setCsrfToken, ApiError } from '../api.js';
import { el, render } from '../dom.js';
import { apply, onLanguageChange, t } from '../i18n.js';
import { appShell } from '../navigation.js';
import type { BackgroundManifestEntry } from '../backgroundAssets.js';
import {
  button,
  chip,
  confirmDialog,
  dialog,
  emptyState,
  errorText,
  field,
  notice,
  setBusy,
  skeleton,
  statTile,
  toast,
} from '../ui.js';

type UserRole = 'ADMIN' | 'TRAINER' | 'PLAYER';

interface User {
  id: string;
  username: string;
  email: string | null;
  role: UserRole;
  disabled: boolean;
  /** When the e-mail was confirmed; `null` means not yet confirmed. */
  emailVerifiedAt: string | null;
  createdAt: string;
}

interface MeResponse {
  user: { id: string; username: string; role: UserRole; language?: Language } | null;
  csrfToken?: string;
}

const appElement = document.getElementById('app');
if (!appElement) throw new Error('ZeroPeek: the #app element is missing.');
const app: HTMLElement = appElement;

/**
 * The admin dashboard is this page. The header logo links here from every admin
 * sub-page, so a click always returns to the start of the admin area.
 */
const ADMIN_HOME = './admin.html';

/** Where a signed-out or expired session is sent (the host login). */
const LOGIN_URL = './host.html';

let me: MeResponse['user'] = null;

/** The nodes a repaint updates. Kept together so `refresh` needs no arguments. */
interface AdminView {
  /** Holds either the account table or a state (loading, empty, error). */
  listWrap: HTMLElement;
  /** The table itself, re-attached to `listWrap` when there are rows. */
  table: HTMLTableElement;
  tbody: HTMLElement;
  summary: HTMLElement;
}

function roleLabel(role: UserRole): string {
  if (role === 'ADMIN') return t('admin.roleAdmin');
  if (role === 'TRAINER') return t('admin.roleTrainer');
  return t('admin.rolePlayer');
}

/**
 * Send the user to the login page when the session is gone, so an expired
 * cookie does not leave a dead admin page behind. Returns `true` when it did.
 */
function handleAuthError(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 401) {
    location.href = LOGIN_URL;
    return true;
  }
  return false;
}

/** Load every user and repaint the summary and the table. */
async function refresh(view: AdminView): Promise<void> {
  try {
    const { users } = await get<{ users: User[] }>('/api/admin/users');
    paint(users, view);
  } catch (error) {
    if (handleAuthError(error)) return;
    // The list could not be loaded: replace it with a clear message rather than
    // leaving an empty box that looks like "no users".
    view.listWrap.replaceChildren(
      notice(t('admin.loadFailed', { error: errorText(error) }), 'error'),
    );
  }
}

/** Render the summary tiles and the account table (or the empty state). */
function paint(users: User[], view: AdminView): void {
  const admins = users.filter((user) => user.role === 'ADMIN').length;
  const disabled = users.filter((user) => user.disabled).length;
  view.summary.replaceChildren(
    statTile(String(users.length), t('admin.accounts')),
    statTile(String(admins), t('admin.roleAdmin')),
    statTile(String(disabled), t('admin.disabled')),
  );

  if (users.length === 0) {
    view.listWrap.replaceChildren(emptyState(t('admin.noAccounts'), t('admin.noAccountsHint')));
    return;
  }

  view.listWrap.replaceChildren(view.table);
  view.tbody.replaceChildren(...users.map((user) => row(user, view)));
}

/**
 * One user row: identity, role selector, status and the account actions.
 * `view` is repainted after each successful change so the table always shows
 * what the server actually stored.
 */
function row(user: User, view: AdminView): HTMLElement {
  const isSelf = user.id === me?.id;

  const roleSelect = el(
    'select',
    { class: 'input' },
    el(
      'option',
      { value: 'PLAYER', ...(user.role === 'PLAYER' ? { selected: true } : {}) },
      t('admin.rolePlayer'),
    ),
    el(
      'option',
      { value: 'TRAINER', ...(user.role === 'TRAINER' ? { selected: true } : {}) },
      t('admin.roleTrainer'),
    ),
    el(
      'option',
      { value: 'ADMIN', ...(user.role === 'ADMIN' ? { selected: true } : {}) },
      t('admin.roleAdmin'),
    ),
  );
  roleSelect.disabled = isSelf;
  roleSelect.addEventListener('change', () => {
    const nextRole = roleSelect.value as UserRole;
    if (nextRole === user.role) return;
    changeRole(user, nextRole, roleSelect, view);
  });

  const toggle = button(user.disabled ? t('admin.enable') : t('admin.disable'), {
    small: true,
    variant: user.disabled ? 'secondary' : 'ghost',
    // An admin cannot disable their own account; the server enforces it, and the
    // control is disabled here so the rule is visible rather than surprising.
    disabled: isSelf,
    onClick: () => {
      if (user.disabled) {
        // Re-enabling is not destructive; act directly and report the outcome.
        void mutate(
          async () => {
            await post(`/api/admin/users/${user.id}/disabled`, { disabled: false });
          },
          `${user.username}: ${t('admin.active')}`,
          view,
        );
        return;
      }
      confirmDialog({
        title: t('admin.disableQuestion'),
        body: t('admin.disableBody', { user: user.username }),
        confirmLabel: t('admin.disableAccount'),
        onConfirm: () => {
          void mutate(
            async () => {
              await post(`/api/admin/users/${user.id}/disabled`, { disabled: true });
            },
            `${user.username}: ${t('admin.disabled')}`,
            view,
          );
        },
      });
    },
  });

  return el(
    'tr',
    null,
    el(
      'td',
      { 'data-label': t('admin.users') },
      el('strong', null, user.username),
      isSelf ? el('span', { class: 'muted' }, ` (${t('common.you')})`) : null,
      user.email ? el('div', { class: 'muted' }, user.email) : null,
    ),
    el(
      'td',
      { 'data-label': t('admin.role') },
      el(
        'div',
        { class: 'admin__cell' },
        roleSelect,
        chip(roleLabel(user.role), user.role === 'ADMIN' ? 'accent' : 'cyan'),
      ),
    ),
    el(
      'td',
      { 'data-label': t('common.status') },
      el(
        'div',
        { class: 'admin__cell' },
        chip(
          user.disabled ? t('admin.disabled') : t('admin.active'),
          user.disabled ? 'bad' : 'ok',
          true,
        ),
        emailStatusChip(user),
      ),
    ),
    el(
      'td',
      { 'data-label': t('common.actions') },
      el(
        'div',
        { class: 'admin__actions' },
        toggle,
        verifyButton(user, view),
        button(t('admin.resetPassword'), { small: true, onClick: () => resetPassword(user) }),
      ),
    ),
  );
}

/**
 * The e-mail confirmation state of an account. An account without an address
 * cannot be confirmed, and a confirmed one has nothing left to do, so both are
 * shown as plain facts; only an unconfirmed address is a call to action.
 */
function emailStatusChip(user: User): HTMLElement {
  if (!user.email) return chip(t('admin.noEmail'), 'muted');
  if (user.emailVerifiedAt) return chip(t('admin.emailConfirmed'), 'ok', true);
  return chip(t('admin.emailUnconfirmed'), 'warn', true);
}

/**
 * The "Confirm e-mail" action, shown only for an account that has an address
 * that is not confirmed yet. Confirming an already-confirmed account would be a
 * no-op, so the control is simply absent. The server enforces the same rule.
 */
function verifyButton(user: User, view: AdminView): HTMLElement | null {
  if (!user.email || user.emailVerifiedAt) return null;
  return button(t('admin.confirmEmail'), {
    small: true,
    variant: 'secondary',
    onClick: () => {
      confirmDialog({
        title: t('admin.confirmEmailQuestion'),
        body: `${user.username} (${user.email}) will be marked as confirmed and can sign in immediately. This is meant for accounts whose confirmation e-mail could not be delivered. The password, role, sessions and game data are not touched.`,
        confirmLabel: t('admin.confirmEmail'),
        onConfirm: () => {
          void mutate(
            async () => {
              await post(`/api/admin/users/${user.id}/verified`, {});
            },
            `E-mail confirmed for ${user.username}.`,
            view,
          );
        },
      });
    },
  });
}

/** Run a mutation, report the outcome, and repaint from the server on the way out. */
async function mutate(
  action: () => Promise<void>,
  success: string,
  view: AdminView,
): Promise<void> {
  try {
    await action();
    toast(success, 'success');
  } catch (error) {
    if (handleAuthError(error)) return;
    toast(errorText(error), 'error');
  } finally {
    // Repaint from the server either way, so a failed write cannot leave the
    // row showing a state the server never stored.
    await refresh(view);
  }
}

/**
 * Confirm and apply a role change. The confirmation names the account, the old
 * and the new role, and warns that permissions change; a single stray click
 * therefore cannot re-role someone.
 */
function changeRole(
  user: User,
  nextRole: UserRole,
  select: HTMLSelectElement,
  view: AdminView,
): void {
  let confirmed = false;
  const { close } = dialog({
    title: t('admin.changeRoleQuestion'),
    body: el(
      'div',
      null,
      el('p', null, `${user.username}: ${roleLabel(user.role)} -> ${roleLabel(nextRole)}`),
      el(
        'p',
        { class: 'muted' },
        nextRole === 'ADMIN'
          ? t('admin.roleAdminHint')
          : nextRole === 'TRAINER'
            ? t('admin.roleTrainerHint')
            : t('admin.rolePlayerHint'),
      ),
    ),
    actions: [
      button(t('common.cancel'), { variant: 'ghost', onClick: () => close() }),
      button(t('admin.changeRole'), {
        variant: 'primary',
        onClick: () => {
          confirmed = true;
          close();
          void mutate(
            async () => {
              await post(`/api/admin/users/${user.id}/role`, { role: nextRole });
            },
            `${user.username}: ${roleLabel(nextRole)}`,
            view,
          );
        },
      }),
    ],
    // Dismissed without confirming (Esc or backdrop): put the selector back.
    onClose: () => {
      if (!confirmed) select.value = user.role;
    },
  });
}

/** Ask for a new password in a modal and send it to the server. */
function resetPassword(user: User): void {
  const password = el('input', {
    class: 'input',
    type: 'password',
    autocomplete: 'new-password',
  });
  const error = el('span', { class: 'field__error' });
  const node = field(
    t('admin.newPassword'),
    password,
    t('admin.passwordHint', { min: PASSWORD_MIN_LENGTH }),
  );
  node.append(error);
  const form = el('form', null, node);
  const submit = button(t('common.save'), {
    variant: 'primary',
    onClick: () => form.requestSubmit(),
  });
  const { close } = dialog({
    title: `${t('admin.resetPassword')} – ${user.username}`,
    body: form,
    actions: [button(t('common.cancel'), { variant: 'ghost', onClick: () => close() }), submit],
  });
  form.addEventListener('submit', (event: Event) => {
    event.preventDefault();
    error.textContent = '';
    const value = password.value;
    const issues = validatePassword(value);
    if (issues.length > 0) {
      error.textContent = issues[0]!.message;
      password.setAttribute('aria-invalid', 'true');
      password.focus();
      return;
    }
    void (async () => {
      setBusy(submit, true);
      try {
        await post(`/api/admin/users/${user.id}/password`, { password: value });
        close();
        toast(`${t('common.saved')} ${user.username}`, 'success');
      } catch (err) {
        if (handleAuthError(err)) return;
        error.textContent = errorText(err);
        password.setAttribute('aria-invalid', 'true');
      } finally {
        setBusy(submit, false);
      }
    })();
  });
  password.focus();
}

/**
 * The host's interface-language card (Phase 6.16).
 *
 * It sits in the admin area because this is where a staff account configures
 * itself, but it changes only the **signed-in account's own** view. The id comes
 * from the session on the server, so an administrator cannot use it to switch
 * another account. It governs the host dashboard, the editor and these admin
 * pages — never the beamer text of a running game, and never a player's screen.
 */
function languageCard(): HTMLElement {
  const select = el(
    'select',
    { class: 'input' },
    ...LANGUAGES.map((language: Language) =>
      el(
        'option',
        { value: language, ...(language === me?.language ? { selected: true } : {}) },
        LANGUAGE_NAMES[language],
      ),
    ),
  );

  const save = button(t('common.save'), {
    variant: 'primary',
    onClick: () => {
      void (async () => {
        setBusy(save, true);
        try {
          const result = await put<{ language: Language }>('/api/host/language', {
            language: select.value,
          });
          if (me) me.language = result.language;
          // Applied from the server's answer, then the page rebuilds in the new
          // language. The language change itself re-renders (see `onLanguageChange`).
          apply(result.language);
          toast(t('common.languageSaved'), 'success');
        } catch (error) {
          if (handleAuthError(error)) return;
          toast(errorText(error), 'error');
        } finally {
          setBusy(save, false);
        }
      })();
    },
  });

  return el(
    'section',
    { class: 'card' },
    el('h2', { class: 'section-title' }, t('admin.language')),
    el('p', { class: 'muted' }, t('admin.languageHint')),
    el(
      'div',
      { class: 'grid grid--2' },
      field(t('common.language'), select, t('settings.hostHint')),
    ),
    el('div', { class: 'admin__form-actions' }, save),
  );
}

/**
 * The backgrounds card (Phase 6.17): one row per catalogue slot.
 *
 * The slots are fixed; an upload or a reset only changes the *image behind* a
 * slot. After every successful change the card re-reads the server state, so
 * what it shows is always what the server actually stores.
 */
function backgroundsCard(): HTMLElement {
  const rows = el('div', { class: 'admin__backgrounds' });
  const status = el('div');

  const card = el(
    'div',
    { class: 'card' },
    el('h2', { class: 'section-title' }, t('admin.backgrounds')),
    el('p', { class: 'field__hint' }, t('admin.backgroundsHint')),
    rows,
    status,
  );

  // Skeletons while the first load is in flight, so the card never reads as
  // "no backgrounds".
  rows.replaceChildren(skeleton('card'), skeleton('card'));
  void loadBackgroundRows(rows, status);

  return card;
}

async function loadBackgroundRows(rows: HTMLElement, status: HTMLElement): Promise<void> {
  try {
    const { backgrounds } = await get<{ backgrounds: BackgroundManifestEntry[] }>(
      '/api/admin/backgrounds',
    );
    status.replaceChildren();
    rows.replaceChildren(
      ...backgrounds.map((slot) => slotRow(slot, () => loadBackgroundRows(rows, status), status)),
    );
  } catch (error) {
    if (handleAuthError(error)) return;
    rows.replaceChildren();
    status.replaceChildren(
      notice(t('admin.backgroundsLoadFailed', { error: errorText(error) }), 'error'),
    );
  }
}

/**
 * One row: the current image as a preview, its state and the two actions.
 *
 * The preview loads through the same path every client uses: a replaced slot
 * serves its bytes from the backend under a versioned URL, a shipped slot from
 * the static file — with a version token of its own, so after a reset the
 * preview is never a stale cached upload.
 */
function slotRow(
  slot: BackgroundManifestEntry,
  reload: () => Promise<void>,
  status: HTMLElement,
): HTMLElement {
  const previewUrl = slot.replaced ? slot.path : `${slot.path}?v=${slot.version}`;

  const fileInput = el('input', {
    type: 'file',
    accept: 'image/jpeg,image/png,image/webp',
    class: 'input',
  });
  fileInput.style.display = 'none';

  const upload = button(t('admin.backgroundsUpload'), { type: 'button' });
  upload.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    void (async () => {
      setBusy(upload, true);
      status.replaceChildren(notice(`${slot.name}: ${file.name} …`, 'info'));
      try {
        // Multipart with a single `file` field — the only upload shape the
        // backend accepts besides a raw image body.
        const form = new FormData();
        form.append('file', file, file.name);
        await putForm(`/api/admin/backgrounds/${slot.id}/image`, form);
        status.replaceChildren(
          notice(t('admin.backgroundsUploadDone', { name: slot.name }), 'success'),
        );
        await reload();
      } catch (error) {
        if (!handleAuthError(error)) {
          status.replaceChildren(
            notice(t('admin.backgroundsUploadFailed', { error: errorText(error) }), 'error'),
          );
        }
      } finally {
        setBusy(upload, false);
      }
    })();
  });

  const actions = el('div', { class: 'admin__background-actions' }, upload);

  const reset = slot.replaced ? button(t('admin.backgroundsReset'), { type: 'button' }) : null;
  if (reset) {
    reset.addEventListener('click', () => {
      confirmDialog({
        title: t('admin.backgroundsReset'),
        body: t('admin.backgroundsResetQuestion', { name: slot.name }),
        confirmLabel: t('admin.backgroundsReset'),
        onConfirm: () => {
          void (async () => {
            setBusy(reset, true);
            try {
              await del(`/api/admin/backgrounds/${slot.id}/image`);
              status.replaceChildren(
                notice(t('admin.backgroundsResetDone', { name: slot.name }), 'success'),
              );
              await reload();
            } catch (error) {
              if (!handleAuthError(error)) {
                status.replaceChildren(notice(errorText(error), 'error'));
              }
            } finally {
              setBusy(reset, false);
            }
          })();
        },
      });
    });
    actions.append(reset);
  }

  return el(
    'div',
    { class: 'admin__background-row' },
    el('img', {
      class: 'admin__background-thumb',
      src: previewUrl,
      alt: slot.name,
      loading: 'lazy',
    }),
    el(
      'div',
      { class: 'admin__background-meta' },
      el('div', { class: 'admin__background-name' }, slot.name),
      el(
        'div',
        { class: 'admin__background-state' },
        slot.replaced
          ? t('admin.backgroundsReplaced', { version: slot.version })
          : t('admin.backgroundsShipped'),
      ),
    ),
    actions,
    fileInput,
  );
}

/** The user management screen. */
async function showUsers(): Promise<void> {
  const tbody = el('tbody');
  const listWrap = el('div');
  const summary = el('div', { class: 'grid grid--3 admin__summary' });
  const table = el(
    'table',
    { class: 'report-table' },
    el(
      'thead',
      null,
      el(
        'tr',
        null,
        el('th', null, t('admin.users')),
        el('th', null, t('admin.role')),
        el('th', null, t('common.status')),
        el('th', null, t('common.actions')),
      ),
    ),
    tbody,
  );
  const view: AdminView = { listWrap, table, tbody, summary };

  const username = el('input', { class: 'input', autocomplete: 'off' });
  const password = el('input', { class: 'input', type: 'password', autocomplete: 'new-password' });
  const roleSelect = el(
    'select',
    { class: 'input' },
    el('option', { value: 'TRAINER' }, t('admin.roleTrainer')),
    el('option', { value: 'ADMIN' }, t('admin.roleAdmin')),
    el('option', { value: 'PLAYER' }, t('admin.rolePlayer')),
  );
  const feedback = el('div');
  const submit = button(t('admin.createUser'), { type: 'submit', variant: 'primary' });

  const usernameField = field(
    t('common.username'),
    username,
    t('admin.usernameHint', { min: USERNAME_MIN_LENGTH }),
  );
  const usernameError = el('span', { class: 'field__error' });
  usernameField.append(usernameError);

  const passwordField = field(
    t('common.password'),
    password,
    t('admin.passwordHint', { min: PASSWORD_MIN_LENGTH }),
  );
  const passwordError = el('span', { class: 'field__error' });
  passwordField.append(passwordError);

  /** Show a validation issue on its field, or clear every field error. */
  const showFieldIssues = (issues: ValidationIssue[]): boolean => {
    usernameError.textContent = '';
    passwordError.textContent = '';
    username.removeAttribute('aria-invalid');
    password.removeAttribute('aria-invalid');
    for (const issue of issues) {
      if (issue.path === 'username') {
        usernameError.textContent = issue.message;
        username.setAttribute('aria-invalid', 'true');
      } else if (issue.path === 'password') {
        passwordError.textContent = issue.message;
        password.setAttribute('aria-invalid', 'true');
      }
    }
    if (issues.length === 0) return false;
    (issues[0]!.path === 'password' ? password : username).focus();
    return true;
  };

  const createForm = el(
    'form',
    {
      class: 'card',
      onsubmit: (event: Event) => {
        event.preventDefault();
        feedback.replaceChildren();
        const issues = [
          ...validateUsername(username.value.trim()),
          ...validatePassword(password.value),
        ];
        if (showFieldIssues(issues)) return;
        void (async () => {
          setBusy(submit, true);
          try {
            await post('/api/admin/users', {
              username: username.value.trim(),
              password: password.value,
              role: roleSelect.value as UserRole,
            });
            username.value = '';
            password.value = '';
            showFieldIssues([]);
            feedback.replaceChildren(notice(t('admin.userCreated'), 'success'));
            await refresh(view);
          } catch (error) {
            if (handleAuthError(error)) return;
            // A taken username belongs on the field; anything else is a notice.
            if (error instanceof ApiError && error.code === 'username_taken') {
              showFieldIssues([{ path: 'username', message: error.message }]);
            } else {
              feedback.replaceChildren(notice(errorText(error), 'error'));
            }
          } finally {
            setBusy(submit, false);
          }
        })();
      },
    },
    el('h2', { class: 'section-title' }, t('admin.addUser')),
    el(
      'div',
      { class: 'grid grid--3' },
      usernameField,
      passwordField,
      field(t('admin.role'), roleSelect),
    ),
    feedback,
    el('div', { class: 'admin__form-actions' }, submit),
  );

  render(
    app,
    appShell({
      role: 'host',
      active: 'admin',
      badge: 'Admin',
      isAdmin: true,
      brandHref: ADMIN_HOME,
      title: t('admin.title'),
      actions: [
        button(t('host.title'), { onClick: () => (location.href = './host.html') }),
        button(t('editor.title'), { onClick: () => (location.href = './editor.html') }),
      ],
      children: [
        el(
          'section',
          { class: 'wrap' },
          summary,
          languageCard(),
          backgroundsCard(),
          createForm,
          el('h2', { class: 'section-title' }, t('admin.accounts')),
          listWrap,
        ),
      ],
    }),
  );

  // Show placeholders while the first load is in flight, so the table never
  // appears as an empty box.
  listWrap.replaceChildren(
    el('div', { class: 'card' }, skeleton('text'), skeleton('text'), skeleton('text')),
  );
  await refresh(view);
}

/** Bootstrap: require a session, require the ADMIN role, then load the page. */
void (async () => {
  try {
    const session = await get<MeResponse>('/api/auth/me');
    if (!session.user) {
      location.href = LOGIN_URL;
      return;
    }
    if (session.csrfToken) setCsrfToken(session.csrfToken);
    me = session.user;
    if (me.role !== 'ADMIN') {
      render(app, notice(t('admin.requiresAdmin'), 'error'));
      return;
    }
    // The host surface renders in this account's language. Rebuilding after a
    // change keeps every label (and the table) in step without a reload.
    apply(me.language);
    onLanguageChange(() => {
      void showUsers();
    });
    await showUsers();
  } catch (error) {
    if (handleAuthError(error)) return;
    toast(errorText(error), 'error');
  }
})();
