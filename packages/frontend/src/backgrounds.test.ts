/**
 * Backgrounds page tests (Phase 6.19).
 *
 * Phase 6.17 introduced the shared backgrounds card and Phase 6.18/6.19 moved
 * background management out of the admin settings page into its own
 * "Hintergründe" surface (`backgrounds.html`). This file drives the real
 * `pages/backgrounds.ts` module in jsdom and pins the single-home contract:
 *
 *   1. An admin gets the card with all ten fixed slots – previews, the
 *      replace control per slot and the reset action for replaced slots.
 *   2. A reset asks first (confirmation dialog) and only then sends DELETE;
 *      afterwards the card re-reads the server state.
 *   3. A non-admin sees the plain notice, no card and no manifest request.
 *   4. Without a session the page hands over to the login.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call {
  url: string;
  method: string;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

function stubFetch(
  handler: (url: string, method: string) => { status?: number; body: unknown },
): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url: String(url), method });
    const answer = handler(String(url), method);
    return jsonResponse(answer.status ?? 200, answer.body);
  });
  return calls;
}

/** Replace jsdom's location so assignments do not trigger real navigation. */
function stubLocation(): { href: string } {
  const fake = { href: './backgrounds.html', pathname: './backgrounds.html', search: '' };
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: fake,
  });
  return fake;
}

const ADMIN_ME = {
  user: { id: 'a1', username: 'root', role: 'ADMIN', language: 'en' },
  csrfToken: 'csrf-token',
};

const TRAINER_ME = {
  user: { id: 't1', username: 'trainer', role: 'TRAINER', language: 'en' },
  csrfToken: 'csrf-token',
};

/** The session the page should pick up for this test. */
let ME: {
  user: { id: string; username: string; role: string; language?: string } | null;
  csrfToken?: string;
};

/** The ten fixed catalogue slots the server stores. Two are replaced uploads so
 * the reset action can be exercised; the manifest shrinks on reset, exactly as
 * the real server would answer the re-read. */
const CATALOGUE = [
  'synthwave_skyline',
  'synthwave_wueste',
  'synthwave_weltraum',
  'neon_harbor',
  'pixel_dune',
  'lunar_dock',
  'circuit_valley',
  'midnight_mesa',
  'static_forest',
  'analog_shore',
].map((id, index) => ({
  id,
  name: id,
  order: index + 1,
  replaced: index === 0 || index === 1,
  version: index === 0 ? 2 : 1,
  path: index < 2 ? `/api/admin/backgrounds/${id}/image` : `/backgrounds/${id}.webp`,
  mimeType: 'image/webp',
  sizeBytes: 100_000,
  file: `${id}.webp`,
}));

let manifest = CATALOGUE.map((slot) => ({ ...slot }));

function defaultHandler(url: string, method: string): { status?: number; body: unknown } {
  if (url.startsWith('/api/auth/me')) {
    return { body: ME };
  }
  if (url.startsWith('/api/admin/backgrounds/') && method === 'DELETE') {
    // Server truth: the slot is back to its shipped image.
    // URL shape: /api/admin/backgrounds/<slotId>/image
    const slotId = url.split('/')[4];
    manifest = manifest.map((slot) =>
      slot.id === slotId
        ? { ...slot, replaced: false, version: 0, path: `/backgrounds/${slot.id}.webp` }
        : slot,
    );
    return { body: { ok: true } };
  }
  if (url === '/api/admin/backgrounds') return { body: { backgrounds: manifest } };
  return { status: 404, body: { error: { code: 'not_found', message: 'nope' } } };
}

async function boot(): Promise<Call[]> {
  vi.resetModules();
  manifest = CATALOGUE.map((slot) => ({ ...slot }));
  const calls = stubFetch(defaultHandler);
  document.body.innerHTML = '<main id="app"></main>';
  await import('./pages/backgrounds.js');
  await vi.waitFor(() => {
    if (!document.getElementById('app')?.textContent?.trim()) throw new Error('not rendered yet');
  });
  return calls;
}

const APP = () => document.getElementById('app') as HTMLElement;

const rows = () => APP().querySelectorAll('.admin__background-row');

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('backgrounds page', () => {
  it('shows an admin every slot with its preview and the replace control', async () => {
    ME = ADMIN_ME;
    await boot();
    expect(rows()).toHaveLength(10);
    // Previews: replaced slots point at the backend, shipped ones at the static file.
    const thumbs = [...APP().querySelectorAll<HTMLImageElement>('.admin__background-thumb')].map(
      (img) => img.src,
    );
    expect(thumbs[0]).toContain('/api/admin/backgrounds/synthwave_skyline/image');
    expect(thumbs[2]).toContain('/backgrounds/synthwave_weltraum.webp');
    // One replace control per slot.
    const labels = [...APP().querySelectorAll('.admin__background-actions button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(labels.filter((label) => label === 'Replace')).toHaveLength(10);
  });

  it('offers a reset only for replaced slots, behind a confirmation', async () => {
    ME = ADMIN_ME;
    const calls = await boot();
    // Both replaced slots carry a reset button, the shipped ones do not.
    const rowButtons = [...APP().querySelectorAll('.admin__background-row')].map((row) =>
      [...row.querySelectorAll('button')].map((b) => b.textContent?.trim()),
    );
    expect(rowButtons[0]).toContain('Reset');
    expect(rowButtons[2]).not.toContain('Reset');

    const reset = [...rows()[0]!.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Reset',
    )!;
    reset.click();
    const panel = document.querySelector('[role="dialog"]');
    expect(panel).not.toBeNull();
    // No DELETE before the confirmation.
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);

    const confirm = [...(panel as ParentNode).querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Reset',
    )!;
    confirm.click();
    // The re-read after the DELETE repaints the slot as shipped again – the
    // transient "was reset" notice is replaced by it, so wait for the new state.
    await vi.waitFor(() => {
      const labels = [...rows()[0]!.querySelectorAll('button')].map((b) => b.textContent?.trim());
      if (labels.includes('Reset')) throw new Error('slot still replaced');
    });
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    // The card re-reads the server after the reset.
    expect(calls.filter((call) => call.url === '/api/admin/backgrounds').length).toBe(2);
    // The slot itself survived – still ten rows.
    expect(rows()).toHaveLength(10);
  });

  it('tells a non-admin that the page needs an administrator', async () => {
    ME = TRAINER_ME;
    const calls = await boot();
    expect(APP().textContent).toContain('This page requires an administrator account.');
    expect(rows()).toHaveLength(0);
    expect(calls.some((call) => call.url.includes('/api/admin/backgrounds'))).toBe(false);
  });

  it('hands an anonymous visitor over to the login', async () => {
    ME = { user: null };
    const location = stubLocation();
    const calls = stubFetch((url) =>
      url.startsWith('/api/auth/me') ? { body: ME } : { status: 401, body: {} },
    );
    document.body.innerHTML = '<main id="app"></main>';
    vi.resetModules();
    await import('./pages/backgrounds.js');
    await vi.waitFor(() => {
      if (location.href !== './host.html') throw new Error(`redirected to ${location.href}`);
    });
    expect(calls.some((call) => call.url.includes('/api/admin/backgrounds'))).toBe(false);
  });
});
