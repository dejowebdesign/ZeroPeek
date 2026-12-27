/**
 * The backgrounds management card (Phase 6.17) — the shared heart of the
 * "Hintergründe" surface.
 *
 * It is a component, not a page: since Phase 6.19 it is rendered by exactly
 * one surface, `backgrounds.html` (the navigation entry) — the duplicate on the
 * admin settings page was removed so background management has a single home.
 * Both before and after, it shows exactly the ten catalogue slots the server
 * stores; an upload or a reset only changes the image *behind* a slot, never
 * the slot itself.
 */

import { ApiError, del, get, putForm } from './api.js';
import { el } from './dom.js';
import { t } from './i18n.js';
import { button, confirmDialog, errorText, notice, setBusy, skeleton } from './ui.js';
import type { BackgroundManifestEntry } from './backgroundAssets.js';

const LOGIN_URL = './host.html';

/**
 * The backgrounds card: one row per catalogue slot.
 *
 * The slots are fixed; an upload or a reset only changes the *image behind* a
 * slot. After every successful change the card re-reads the server state, so
 * what it shows is always what the server actually stores.
 */
export function backgroundsCard(): HTMLElement {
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

/** Load the slots from the server and paint one row per slot. */
export async function loadBackgroundRows(rows: HTMLElement, status: HTMLElement): Promise<void> {
  try {
    const { backgrounds } = await get<{ backgrounds: BackgroundManifestEntry[] }>(
      '/api/admin/backgrounds',
    );
    status.replaceChildren();
    rows.replaceChildren(
      ...backgrounds.map((slot) => slotRow(slot, () => loadBackgroundRows(rows, status), status)),
    );
  } catch (error) {
    if (handleAuthFailure(error)) return;
    rows.replaceChildren();
    status.replaceChildren(
      notice(t('admin.backgroundsLoadFailed', { error: errorText(error) }), 'error'),
    );
  }
}

/** Send the user to the login when the session expired mid-edit. */
function handleAuthFailure(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 401) {
    location.href = LOGIN_URL;
    return true;
  }
  return false;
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
        status.replaceChildren(
          notice(t('admin.backgroundsUploadFailed', { error: errorText(error) }), 'error'),
        );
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
              status.replaceChildren(notice(errorText(error), 'error'));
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
