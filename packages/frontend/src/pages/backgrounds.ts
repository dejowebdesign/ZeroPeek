/**
 * Page entry: background image management (Phase 6.17).
 *
 * Reachable through the "Hintergründe" entry in the host navigation (linked for
 * admins; still a placeholder for everyone else, because every upload route is
 * admin-only). The page renders the shared backgrounds card — the ten fixed
 * catalogue slots with upload/replace/reset per slot — and nothing else, so the
 * quiz-time selection (manual, random, carousel) is untouched.
 */

import { ApiError, get, setCsrfToken } from '../api.js';
import { backgroundsCard } from '../backgroundsCard.js';
import { el, render } from '../dom.js';
import { apply, t } from '../i18n.js';
import { appShell } from '../navigation.js';
import { errorText, notice, toast } from '../ui.js';

const LOGIN_URL = './host.html';

interface MeResponse {
  user: { role: string; language?: string } | null;
  csrfToken?: string;
}

/** Bootstrap: require a session, require the ADMIN role, then render the card. */
void (async () => {
  const app = document.getElementById('app') as HTMLElement;
  try {
    const session = await get<MeResponse>('/api/auth/me');
    if (!session.user) {
      location.href = LOGIN_URL;
      return;
    }
    if (session.csrfToken) setCsrfToken(session.csrfToken);
    apply(session.user.language);

    if (session.user.role !== 'ADMIN') {
      render(
        app,
        appShell({
          role: 'host',
          active: 'backgrounds',
          children: [notice(t('admin.requiresAdmin'), 'error')],
        }),
      );
      return;
    }

    render(
      app,
      appShell({
        role: 'host',
        active: 'backgrounds',
        title: t('admin.backgrounds'),
        isAdmin: true,
        children: [el('section', { class: 'wrap' }, backgroundsCard())],
      }),
    );
  } catch (error) {
    if (error instanceof ApiError) {
      render(app, notice(errorText(error), 'error'));
      return;
    }
    toast(errorText(error), 'error');
  }
})();
