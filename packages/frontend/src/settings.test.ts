/**
 * Player settings page tests (Phase 6.16).
 *
 * These drive the real `pages/settings.ts` module in jsdom. Only `fetch` is
 * stubbed (the network boundary); the DOM builder, the i18n runtime and the UI
 * components are production code.
 *
 * The rules this file pins down, all of them from the phase contract:
 *
 *   1. A guest sees the picker **disabled** with an honest hint — no dead control
 *      that pretends to save, and no hidden feature.
 *   2. A signed-in player sees the picker enabled and preselected on the
 *      account's language, and the page itself renders in that language.
 *   3. Saving sends the choice to `PUT /api/profile/language` and adopts the
 *      **server's** answer — the server is the authority, not the local value.
 *   4. A failed save is reported and leaves the stored language in place.
 *   5. The calm switch is browser-local: it writes the existing storage key and
 *      never touches the account.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call {
  url: string;
  method: string;
  payload?: unknown;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

/** Install a fetch stub that records calls and answers from a route table. */
function stubFetch(routes: Array<{ match: RegExp; status?: number; body: unknown }>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const payload = init.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ url, method: init.method ?? 'GET', payload });
    const route = routes.find((candidate) => candidate.match.test(url));
    if (!route) return jsonResponse(404, { error: { code: 'not_found', message: 'nope' } });
    return jsonResponse(route.status ?? 200, route.body);
  });
  return calls;
}

const GUEST = { user: null, csrfToken: 'csrf-token' };
const PLAYER_EN = {
  user: { id: 'p1', username: 'alice', role: 'PLAYER', language: 'en' },
  csrfToken: 'csrf-token',
};

async function boot(): Promise<void> {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  await import('./pages/settings.js');
  await vi.waitFor(() => {
    if (!document.getElementById('app')?.textContent?.trim()) throw new Error('not rendered');
  });
}

let realGetContext: typeof HTMLCanvasElement.prototype.getContext;

const APP = (): HTMLElement => document.getElementById('app') as HTMLElement;
const text = (): string => APP().textContent ?? '';
const select = (): HTMLSelectElement => {
  const node = APP().querySelector<HTMLSelectElement>('select');
  if (!node) throw new Error('no language select');
  return node;
};
const saveButton = (): HTMLButtonElement => {
  const node = [...APP().querySelectorAll('button')].find(
    (candidate) => candidate.textContent === 'Save' || candidate.textContent === 'Speichern',
  );
  if (!node) throw new Error('no save button');
  return node;
};

beforeEach(() => {
  realGetContext = HTMLCanvasElement.prototype.getContext;
  // jsdom has no 2D context; the page's starfield asks for one on boot.
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as typeof HTMLCanvasElement.prototype.getContext;
  window.localStorage.clear();
});

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = realGetContext;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  window.localStorage.clear();
});

describe('settings page – language', () => {
  it('shows the picker disabled for a guest, with an honest explanation', async () => {
    stubFetch([{ match: /\/api\/player-auth\/me$/, body: GUEST }]);
    await boot();

    expect(select().disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    // No account means no stored language, so the surface is the product default.
    expect(document.documentElement.lang).toBe('de');
    expect(text()).toContain('Kein Konto verbunden');
  });

  it('renders in the account language and preselects it', async () => {
    stubFetch([{ match: /\/api\/player-auth\/me$/, body: PLAYER_EN }]);
    await boot();

    expect(document.documentElement.lang).toBe('en');
    expect(select().value).toBe('en');
    expect(select().disabled).toBe(false);
    expect(text()).toContain('Settings');
    expect(text()).toContain('Language');
  });

  it('offers every language of the shared contract, each in its own name', async () => {
    stubFetch([{ match: /\/api\/player-auth\/me$/, body: PLAYER_EN }]);
    await boot();

    const options = [...select().options].map((option) => [option.value, option.textContent]);
    expect(options).toEqual([
      ['de', 'Deutsch'],
      ['en', 'English'],
    ]);
  });

  it('saves through PUT /api/profile/language and adopts the server answer', async () => {
    const calls = stubFetch([
      { match: /\/api\/player-auth\/me$/, body: PLAYER_EN },
      { match: /\/api\/profile\/language$/, body: { language: 'de' } },
    ]);
    await boot();

    select().value = 'de';
    saveButton().click();

    await vi.waitFor(() => {
      if (!calls.some((call) => call.url.includes('/api/profile/language'))) {
        throw new Error('not saved yet');
      }
    });

    const save = calls.find((call) => call.url.includes('/api/profile/language'))!;
    expect(save.method).toBe('PUT');
    expect(save.payload).toEqual({ language: 'de' });

    // The server said `de`, so the page is German — not the English it booted in.
    await vi.waitFor(() => {
      if (document.documentElement.lang !== 'de') throw new Error('not applied');
    });
    expect(select().value).toBe('de');
  });

  it('reports a failed save and keeps the stored language', async () => {
    stubFetch([
      { match: /\/api\/player-auth\/me$/, body: PLAYER_EN },
      {
        match: /\/api\/profile\/language$/,
        status: 400,
        body: { error: { code: 'bad_request', message: 'no' } },
      },
    ]);
    await boot();

    select().value = 'de';
    saveButton().click();

    await vi.waitFor(() => {
      if (!APP().querySelector('.notice, [role="alert"]')) throw new Error('no error shown');
    });
    // Nothing was applied, so the surface stays in the account's language.
    expect(document.documentElement.lang).toBe('en');
  });

  it('has no second language mechanism — the calm switch stays browser-local', async () => {
    const calls = stubFetch([{ match: /\/api\/player-auth\/me$/, body: PLAYER_EN }]);
    await boot();

    const calm = APP().querySelector<HTMLInputElement>('#calm');
    if (!calm) throw new Error('no calm switch');
    calm.checked = true;
    calm.dispatchEvent(new Event('change', { bubbles: true }));

    // One storage key, no request: the comfort setting is not an account fact.
    expect(window.localStorage.getItem('zeropeek.calm')).toBe('1');
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
  });
});
