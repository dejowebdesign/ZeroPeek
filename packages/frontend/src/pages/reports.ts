/**
 * Page entry: the reports surface (Phase 6.18).
 *
 * Finished games live here, not on the host overview: the overview prepares and
 * runs games, this page reads and exports them. It reuses everything the
 * overview used before — the same `/api/reports/games/finished` list (same
 * pagination contract), the same per-game report, the same CSV export URL and
 * the same confirmed delete — so the stored history and its data are identical.
 *
 * The page is host-staff only: every report route is `requireStaff` on the
 * server, and a page without a valid host session goes back to the login.
 */

import { del, get, setCsrfToken } from '../api.js';
import { el, render } from '../dom.js';
import { apply, t } from '../i18n.js';
import { appShell } from '../navigation.js';
import { button, confirmDialog, emptyState, errorText, toast } from '../ui.js';

const LOGIN_URL = './host.html';
const PAGE_SIZE = 10;

interface MeResponse {
  user: { id: string; username: string; role: string; language?: string } | null;
  csrfToken?: string;
}

/** A finished game row from `/api/reports/games/finished`. */
interface FinishedGame {
  id: string;
  createdAt: string;
  quiz: { id: string | null; title: string } | null;
  _count: { players: number };
}

interface FinishedGamesPage {
  games: FinishedGame[];
  total: number;
  page: number;
  pageSize: number;
}

let me: MeResponse['user'] = null;
let page = 1;

const app = document.getElementById('app') as HTMLElement;

function gameTitle(game: FinishedGame): string {
  return game.quiz?.title ?? t('host.deletedQuiz');
}

/** The shell shared by both views of this page. */
function shell(children: Node[], title: string): HTMLElement {
  return appShell({
    role: 'host',
    active: 'reports',
    badge: true,
    isAdmin: me?.role === 'ADMIN',
    title,
    children,
  });
}

/** The list view: every finished game, newest first, with its actions. */
async function showList(): Promise<void> {
  try {
    const finishedPage = await get<FinishedGamesPage>(
      `/api/reports/games/finished?page=${page}&pageSize=${PAGE_SIZE}`,
    );

    const totalPages = Math.max(1, Math.ceil(finishedPage.total / finishedPage.pageSize));
    if (page > totalPages) {
      // A delete on the last page can empty it; land on the last real page.
      page = totalPages;
      await showList();
      return;
    }

    render(
      app,
      shell(
        [
          finishedPage.games.length
            ? finishedList(finishedPage)
            : emptyState(t('host.finishedGames'), t('reports.empty')),
          ...(totalPages > 1 ? [pagination(totalPages)] : []),
        ],
        t('nav.reports'),
      ),
    );
  } catch (error) {
    toast(errorText(error), 'error');
  }
}

function finishedList(finishedPage: FinishedGamesPage): HTMLElement {
  const games = finishedPage.games;
  const list = el(
    'ul',
    { class: 'report-list' },
    ...games.map((game) =>
      el(
        'li',
        { class: 'report-list__item card' },
        el('h3', null, gameTitle(game)),
        el(
          'p',
          { class: 'muted' },
          `${t('host.playersCount', { count: game._count.players })} · ${new Date(game.createdAt).toLocaleString()}`,
        ),
        el(
          'div',
          { class: 'quiz-list__actions' },
          button(t('host.viewReport'), {
            onClick: () => {
              history.pushState(null, '', `?game=${game.id}`);
              void showGame(game.id);
            },
          }),
          button(t('host.rankingCsv'), {
            onClick: () => {
              location.href = `/api/reports/games/${game.id}/ranking.csv`;
            },
          }),
          button(t('host.deleteGame'), {
            variant: 'danger',
            onClick: () => {
              confirmDialog({
                title: t('host.deleteGameQuestion'),
                body: t('host.deleteGameBody', { quiz: gameTitle(game) }),
                confirmLabel: t('host.deleteGame'),
                onConfirm: () => {
                  void (async () => {
                    try {
                      await del<{ ok: true }>(`/api/reports/games/${game.id}`);
                      toast(t('host.gameDeleted'), 'success');
                      await showList();
                    } catch (error) {
                      toast(errorText(error), 'error');
                    }
                  })();
                },
              });
            },
          }),
        ),
      ),
    ),
  );
  return list;
}

function pagination(totalPages: number): HTMLElement {
  return el(
    'nav',
    { class: 'report-pagination', 'aria-label': t('host.finishedGamesPages') },
    ...Array.from({ length: totalPages }, (_, index) => {
      const target = index + 1;
      const pageButton = button(String(target), {
        small: true,
        variant: target === page ? 'primary' : 'secondary',
        ariaLabel: `Page ${target}`,
        onClick: () => {
          if (target === page) return;
          page = target;
          void showList();
        },
      });
      if (target === page) pageButton.setAttribute('aria-current', 'page');
      return pageButton;
    }),
  );
}

/** The report view for one finished game — the same data the overview showed. */
async function showGame(id: string): Promise<void> {
  try {
    const report = await get<{
      quiz: { id: string; title: string; questionCount: number };
      players: Array<{ nickname: string; score: number; rank: number }>;
      questions: Array<{ text: string; answered: number; correct: number }>;
    }>(`/api/reports/games/${id}`);
    render(
      app,
      shell(
        [
          el('h2', { class: 'section-title' }, t('host.players')),
          el(
            'ol',
            { class: 'leaderboard' },
            ...report.players.map((player) =>
              el(
                'li',
                { class: 'leaderboard__row' },
                el('span', { class: 'leaderboard__rank' }, String(player.rank)),
                el('span', { class: 'leaderboard__name' }, player.nickname),
                el('span', { class: 'leaderboard__score' }, String(player.score)),
              ),
            ),
          ),
          el('h2', { class: 'section-title' }, t('host.questions')),
          el(
            'table',
            { class: 'report-table' },
            el(
              'thead',
              null,
              el(
                'tr',
                null,
                el('th', null, 'Question'),
                el('th', null, t('host.answered')),
                el('th', null, 'Correct'),
              ),
            ),
            el(
              'tbody',
              null,
              ...report.questions.map((question) =>
                el(
                  'tr',
                  null,
                  el('td', { 'data-label': 'Question' }, question.text),
                  el('td', { 'data-label': t('host.answered') }, String(question.answered)),
                  el('td', { 'data-label': 'Correct' }, String(question.correct)),
                ),
              ),
            ),
          ),
        ],
        report.quiz.title,
      ),
    );
  } catch (error) {
    toast(errorText(error), 'error');
    history.replaceState(null, '', location.pathname);
    await showList();
  }
}

// Boot: a host session is required — every report route is staff-only.
void (async () => {
  try {
    const session = await get<MeResponse>('/api/auth/me');
    if (!session.user) {
      location.href = LOGIN_URL;
      return;
    }
    me = session.user;
    if (session.csrfToken) setCsrfToken(session.csrfToken);
    apply(session.user.language);

    const gameId = new URLSearchParams(location.search).get('game');
    if (gameId) await showGame(gameId);
    else await showList();
  } catch {
    location.href = LOGIN_URL;
  }
})();
