/**
 * Reports page tests (Phase 6.18).
 *
 * These drive the real `pages/reports.ts` module in jsdom. Only `fetch` and,
 * where a real navigation would leave the page, `location` are stubbed; the DOM
 * builder, the i18n runtime and the UI components are production code.
 *
 * The rules this file pins down:
 *
 *   1. Every finished game appears with its quiz name, participant count and
 *      date — the data the host overview used to show, now on "Berichte".
 *   2. "Bericht ansehen" fetches `/api/reports/games/:id` and renders the
 *      ranking and the question table; a `?game=<id>` deep link opens it
 *      directly.
 *   3. The CSV button points at the same ranking export URL as before.
 *   4. Delete asks first (confirmation dialog) and only then sends DELETE;
 *      after the server answers, the list is re-read.
 *   5. Without a session the page hands over to the login (host.html).
 *   6. The finished games are gone from the host overview source — the list
 *      lives here and only here.
 *   7. The navigation renders "Berichte" as a link without the "Bald" badge;
 *      the still-unbuilt entries keep theirs.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

interface Call {
  url: string;
  method: string;
}

interface FinishedGame {
  id: string;
  createdAt: string;
  quiz: { id: string | null; title: string } | null;
  _count: { players: number };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

/** Install a fetch stub that records every call and answers from a handler. */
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
function stubLocation(search = ''): { href: string } {
  const fake = { href: `./reports.html${search}`, pathname: './reports.html', search };
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: fake,
  });
  return fake;
}

const ME = {
  user: { id: 'u1', username: 'reporter', role: 'TRAINER', language: 'de' },
  csrfToken: 'csrf-token',
};

const GAME_ONE: FinishedGame = {
  id: 'g1',
  createdAt: '2026-12-27T19:10:00.000Z',
  quiz: { id: 'q1', title: 'Filmquiz' },
  _count: { players: 7 },
};
const GAME_TWO: FinishedGame = {
  id: 'g2',
  createdAt: '2026-12-20T18:00:00.000Z',
  quiz: { id: null, title: 'Gelöschtes Quiz' },
  _count: { players: 3 },
};

const REPORT_ONE = {
  quiz: { id: 'q1', title: 'Filmquiz', questionCount: 2 },
  players: [
    { nickname: 'Ada', score: 2000, rank: 1 },
    { nickname: 'Bo', score: 1000, rank: 2 },
  ],
  questions: [
    { text: 'Frage 1', answered: 2, correct: 2 },
    { text: 'Frage 2', answered: 1, correct: 0 },
  ],
};

let finishedGames: FinishedGame[];

function defaultHandler(url: string, method: string): { status?: number; body: unknown } {
  if (url.startsWith('/api/auth/me')) return { body: ME };
  if (url.startsWith('/api/reports/games/finished'))
    return { body: { games: finishedGames, total: finishedGames.length, page: 1, pageSize: 10 } };
  if (url === '/api/reports/games/g1' && method === 'DELETE') {
    // The server truth: the game is gone, the rest of the history is not.
    finishedGames = finishedGames.filter((game) => game.id !== 'g1');
    return { body: { ok: true } };
  }
  if (url === '/api/reports/games/g1') return { body: REPORT_ONE };
  return { status: 404, body: { error: { code: 'not_found', message: 'nope' } } };
}

async function boot(search = '', { stubLoc = true }: { stubLoc?: boolean } = {}): Promise<Call[]> {
  vi.resetModules();
  finishedGames = [GAME_ONE, GAME_TWO];
  if (stubLoc) stubLocation(search);
  const calls = stubFetch(defaultHandler);
  document.body.innerHTML = '<main id="app"></main>';
  await import('./pages/reports.js');
  await vi.waitFor(() => {
    if (!app().textContent?.trim()) throw new Error('not rendered yet');
  });
  return calls;
}

const app = (): HTMLElement => document.getElementById('app') as HTMLElement;

const buttonsIn = (root: ParentNode, text: string): HTMLButtonElement[] =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === text);

const rowFor = (title: string): HTMLElement => {
  const row = [...app().querySelectorAll('.report-list__item')].find((item) =>
    item.textContent?.includes(title),
  );
  if (!row) throw new Error(`no list row for ${title}`);
  return row as HTMLElement;
};

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reports page', () => {
  it('lists every finished game with name, player count and date', async () => {
    await boot();
    const rows = app().querySelectorAll('.report-list__item');
    expect(rows).toHaveLength(2);
    const row = rowFor('Filmquiz');
    expect(row.textContent).toContain('7 Spieler');
    // The same rendering the overview used: the server date as a local string.
    expect(row.textContent).toContain(new Date('2026-12-27T19:10:00.000Z').toLocaleString());
  });

  it('offers report, CSV and delete for every finished game', async () => {
    await boot();
    const actions = rowFor('Filmquiz').querySelectorAll('button');
    expect([...actions].map((b) => b.textContent)).toEqual([
      'Bericht ansehen',
      'Rangliste als CSV',
      'Spiel löschen',
    ]);
  });

  it('opens the full report on "Bericht ansehen"', async () => {
    // No location stub here: the button updates the URL with history.pushState.
    const calls = await boot('', { stubLoc: false });
    const view = buttonsIn(rowFor('Filmquiz'), 'Bericht ansehen')[0]!;
    view.click();
    await vi.waitFor(() => {
      if (!app().querySelector('.leaderboard')) throw new Error('report not rendered');
    });
    expect(calls.some((c) => c.url === '/api/reports/games/g1' && c.method === 'GET')).toBe(true);
    const ranking = [...app().querySelectorAll('.leaderboard__name')].map((n) => n.textContent);
    expect(ranking).toEqual(['Ada', 'Bo']);
    const cells = [...app().querySelectorAll('.report-table td')].map((td) => td.textContent);
    expect(cells).toContain('Frage 1');
    expect(cells).toContain('2');
  });

  it('opens the report directly for a ?game=<id> deep link', async () => {
    await boot('?game=g1');
    await vi.waitFor(() => {
      if (!app().querySelector('.leaderboard')) throw new Error('report not rendered');
    });
    expect(app().textContent).toContain('Ada');
  });

  it('points the CSV button at the unchanged ranking export URL', async () => {
    const location = stubLocation();
    await boot('', { stubLoc: false });
    buttonsIn(rowFor('Filmquiz'), 'Rangliste als CSV')[0]!.click();
    expect(location.href).toBe('/api/reports/games/g1/ranking.csv');
  });

  it('asks before deleting and re-reads the list afterwards', async () => {
    const calls = await boot();
    buttonsIn(rowFor('Filmquiz'), 'Spiel löschen')[0]!.click();
    const panel = document.querySelector('[role="dialog"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('Beendetes Spiel löschen?');

    // The confirm button lives inside the dialog and is what actually deletes.
    const confirm = buttonsIn(panel as ParentNode, 'Spiel löschen')[0]!;
    confirm.click();
    await vi.waitFor(() => {
      const stillThere = [...app().querySelectorAll('.report-list__item')].some((row) =>
        row.textContent?.includes('Filmquiz'),
      );
      if (stillThere) throw new Error('row still there');
    });
    expect(calls.some((c) => c.url === '/api/reports/games/g1' && c.method === 'DELETE')).toBe(
      true,
    );
    // After the delete the page re-requests the list instead of trusting local state.
    expect(calls.filter((c) => c.url.includes('/api/reports/games/finished')).length).toBe(2);
    // The delete re-read proves the order: finished list → delete → finished list.
    const deleteIndex = calls.findIndex((c) => c.method === 'DELETE');
    const refetchIndex = calls.findIndex(
      (c, index) => index > deleteIndex && c.url.includes('/api/reports/games/finished'),
    );
    expect(refetchIndex).toBeGreaterThan(deleteIndex);
    // Everything else stays visible.
    expect(app().textContent).toContain('Gelöschtes Quiz');
  });

  it('never deletes without the confirmation', async () => {
    const calls = await boot();
    buttonsIn(rowFor('Filmquiz'), 'Spiel löschen')[0]!.click();
    const panel = document.querySelector('[role="dialog"]');
    expect(panel).not.toBeNull();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('shows an honest empty state when nothing was played yet', async () => {
    vi.resetModules();
    finishedGames = [];
    stubLocation();
    stubFetch(defaultHandler);
    document.body.innerHTML = '<main id="app"></main>';
    await import('./pages/reports.js');
    await vi.waitFor(() => {
      if (!app().textContent?.trim()) throw new Error('not rendered yet');
    });
    expect(app().querySelector('.empty')).not.toBeNull();
    expect(app().textContent).toContain('Noch keine beendeten Spiele');
  });

  it('hands an anonymous visitor over to the login', async () => {
    vi.resetModules();
    const location = stubLocation();
    stubFetch((url) =>
      url.startsWith('/api/auth/me') ? { body: { user: null } } : { status: 401, body: {} },
    );
    document.body.innerHTML = '<main id="app"></main>';
    await import('./pages/reports.js');
    await vi.waitFor(() => {
      if (location.href !== './host.html') throw new Error(`redirected to ${location.href}`);
    });
  });
});

describe('the shell navigation of the reports page', () => {
  it('renders Berichte as a live link without the soon badge', async () => {
    await boot();
    const link = app().querySelector<HTMLAnchorElement>('a.nav__item[href="./reports.html"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('aria-current')).toBe('page');
    expect(link?.querySelector('.nav__soon')).toBeNull();
    expect(link?.textContent).toContain('Berichte');
  });

  it('keeps the not-yet-built entries as placeholders', async () => {
    await boot();
    const soon = [...app().querySelectorAll('.nav__item--soon')];
    const labels = soon.map((item) => item.textContent ?? '');
    expect(labels.some((label) => label.includes('Lobby'))).toBe(true);
    expect(labels.every((label) => !label.includes('Berichte'))).toBe(true);
  });
});

describe('the overview no longer carries finished games', () => {
  const hostSource = readFileSync(join(here, 'pages/host.ts'), 'utf8');

  it('the host overview does not fetch or render the finished list', () => {
    expect(hostSource).not.toMatch(/api\/reports\/games\/finished/);
    expect(hostSource).not.toMatch(/report-list__item/);
    expect(hostSource).not.toMatch(/finishedGamesPage/);
    // The full report moved here, too.
    expect(hostSource).not.toMatch(/showReport/);
  });

  it('keeps the quiz selection and game start on the overview', () => {
    expect(hostSource).toContain('hostDashboard');
    expect(hostSource).toContain("'host:create'");
  });
});
