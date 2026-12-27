/**
 * Integration tests for the report endpoints behind the "Berichte" page
 * (Phase 6.18) against a real PostgreSQL. Skipped when no database reachable.
 *
 * The finished-game list, the per-game report, both CSV exports and the
 * confirmed delete existed before this phase — on the host overview. Phase 6.18
 * moved the *presentation* to its own page and left the API untouched; these
 * tests are the functional proof that the reused endpoints behave exactly as the
 * new page expects:
 *
 *   1. Staff-only — anonymous callers are refused on every report route.
 *   2. The finished list is paginated, newest first, and only contains ended
 *      games, with the fields the page shows (title, player count, date).
 *   3. The report shows the same data the overview showed: ranking and
 *      per-question statistics from the played quiz.
 *   4. Both CSVs download with attachment headers and the ranking rows.
 *   5. Deleting requires CSRF, only deletes finished games, removes that
 *      game's players and answers — and changes nothing else: other games,
 *      their answers and the quiz itself survive.
 */

import 'dotenv/config';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { prisma } from './db.js';
import { createUser } from './services/userService.js';
import { canConnect, resetDatabase } from './testing/db.js';

const available = await canConnect();

const STRONG = 'correct-horse-battery';

describe.skipIf(!available)('reports integration', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ config: loadConfig({ NODE_ENV: 'test', COOKIE_SECURE: 'false' }) });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  interface Session {
    cookie: string;
    csrf: string;
    id: string;
  }

  async function signIn(username: string, role: 'TRAINER' | 'ADMIN'): Promise<Session> {
    const user = await createUser({ username, password: STRONG, role });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username, password: STRONG },
    });
    expect(login.statusCode).toBe(200);
    const setCookie = login.headers['set-cookie'];
    return {
      cookie: (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(';')[0]!,
      csrf: login.json().csrfToken,
      id: user.id,
    };
  }

  /** One finished round: quiz, ended game, two seats and their answers. */
  async function seedFinishedGame(title: string, pin: string, hostId: string) {
    const quiz = await prisma.quiz.create({
      data: {
        title,
        questions: {
          create: [
            { type: 'single', text: `${title} – Frage 1`, timeLimit: 20, position: 1 },
            { type: 'single', text: `${title} – Frage 2`, timeLimit: 20, position: 2 },
          ],
        },
      },
    });
    const questions = await prisma.question.findMany({
      where: { quizId: quiz.id },
      orderBy: { position: 'asc' },
    });
    const game = await prisma.game.create({
      data: {
        pin,
        quizId: quiz.id,
        hostId,
        phase: 'end',
        currentIndex: 1,
        startedAt: new Date('2026-12-27T19:00:00Z'),
        endedAt: new Date('2026-12-27T19:10:00Z'),
      },
    });
    const first = await prisma.gamePlayer.create({
      data: {
        gameId: game.id,
        nickname: 'Ada',
        token: `t-${pin}-ada`,
        score: 2_000,
        correctCount: 2,
        totalTimeMs: 3_000,
      },
    });
    const second = await prisma.gamePlayer.create({
      data: {
        gameId: game.id,
        nickname: 'Bo',
        token: `t-${pin}-bo`,
        score: 1_000,
        correctCount: 1,
        totalTimeMs: 4_000,
      },
    });
    await prisma.playerAnswer.createMany({
      data: [
        {
          gameId: game.id,
          playerId: first.id,
          questionId: questions[0]!.id,
          correctness: 1,
          points: 1_000,
        },
        {
          gameId: game.id,
          playerId: first.id,
          questionId: questions[1]!.id,
          correctness: 1,
          points: 1_000,
        },
        {
          gameId: game.id,
          playerId: second.id,
          questionId: questions[0]!.id,
          correctness: 1,
          points: 1_000,
        },
      ],
    });
    return { quiz, game, questions };
  }

  let trainer: Session;

  beforeEach(async () => {
    trainer = await signIn('reporter', 'TRAINER');
  });

  describe('staff-only access', () => {
    it('refuses anonymous callers on every report route', async () => {
      const { game } = await seedFinishedGame('Filmabend', '111111', trainer.id);
      const urls = [
        '/api/reports/games/finished',
        `/api/reports/games/${game.id}`,
        `/api/reports/games/${game.id}/ranking.csv`,
        `/api/reports/games/${game.id}/answers.csv`,
      ];
      for (const url of urls) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode, url).toBe(401);
      }
      const deleted = await app.inject({ method: 'DELETE', url: `/api/reports/games/${game.id}` });
      expect(deleted.statusCode).toBe(401);
    });
  });

  describe('the finished list', () => {
    it('shows finished games newest first with the fields the page renders', async () => {
      await seedFinishedGame('Aelter', '222222', trainer.id);
      const newer = await seedFinishedGame('Junger', '333333', trainer.id);
      // Make the ordering explicit.
      await prisma.game.update({
        where: { id: newer.game.id },
        data: { createdAt: new Date('2026-12-27T12:00:00Z') },
      });
      const older = await prisma.game.findFirst({ where: { pin: '222222' } });
      await prisma.game.update({
        where: { id: older!.id },
        data: { createdAt: new Date('2026-12-26T12:00:00Z') },
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/reports/games/finished?page=1&pageSize=10',
        headers: { cookie: trainer.cookie },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.page).toBe(1);
      expect(body.pageSize).toBe(10);
      expect(body.total).toBe(2);
      expect(body.games.map((game: { quiz: { title: string } }) => game.quiz?.title)).toEqual([
        'Junger',
        'Aelter',
      ]);
      const first = body.games[0];
      expect(first._count.players).toBe(2);
      expect(typeof first.createdAt).toBe('string');
      expect(first.phase).toBe('end');
    });

    it('keeps open games out of the finished list', async () => {
      await seedFinishedGame('Vorbei', '444444', trainer.id);
      await prisma.game.create({ data: { pin: '555555', phase: 'lobby' } });
      const response = await app.inject({
        method: 'GET',
        url: '/api/reports/games/finished?page=1&pageSize=10',
        headers: { cookie: trainer.cookie },
      });
      expect(response.json().total).toBe(1);
    });

    it('refuses nonsense pagination', async () => {
      for (const url of [
        '/api/reports/games/finished?page=0',
        '/api/reports/games/finished?page=1&pageSize=0',
        '/api/reports/games/finished?page=1&pageSize=51',
        '/api/reports/games/finished?page=abc',
      ]) {
        const response = await app.inject({
          method: 'GET',
          url,
          headers: { cookie: trainer.cookie },
        });
        expect(response.statusCode, url).toBe(400);
      }
    });
  });

  describe('the per-game report', () => {
    it('carries the ranking and the per-question statistics', async () => {
      const { game } = await seedFinishedGame('Quiznacht', '666666', trainer.id);
      const response = await app.inject({
        method: 'GET',
        url: `/api/reports/games/${game.id}`,
        headers: { cookie: trainer.cookie },
      });
      expect(response.statusCode).toBe(200);
      const report = response.json();
      expect(report.quiz.title).toBe('Quiznacht');
      expect(report.players.map((p: { nickname: string }) => p.nickname)).toEqual(['Ada', 'Bo']);
      expect(report.players[0]).toMatchObject({ rank: 1, score: 2_000, answered: 2 });
      expect(report.questions).toHaveLength(2);
      expect(report.questions[0]).toMatchObject({ answered: 2, correct: 2 });
      expect(report.questions[1]).toMatchObject({ answered: 1, correct: 1 });
    });

    it('answers 404 for an unknown game', async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/reports/games/${'0'.repeat(32)}`,
        headers: { cookie: trainer.cookie },
      });
      expect(response.statusCode).toBe(404);
    });
  });

  describe('CSV exports', () => {
    it('downloads the ranking as an attachment with the export rows', async () => {
      const { game } = await seedFinishedGame('Exportrunde', '777777', trainer.id);
      const response = await app.inject({
        method: 'GET',
        url: `/api/reports/games/${game.id}/ranking.csv`,
        headers: { cookie: trainer.cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/csv');
      expect(response.headers['content-disposition']).toContain(
        `attachment; filename="zeropeek-game-${game.id}-ranking.csv"`,
      );
      const lines = response.text().trim().split('\n');
      expect(lines[0]).toBe('rank,nickname,score,correct_count,total_time_ms');
      expect(lines[1]).toContain('Ada');
      expect(lines[1].startsWith('1,Ada,2000')).toBe(true);
    });

    it('downloads the answers CSV', async () => {
      const { game } = await seedFinishedGame('Antwortrunde', '888888', trainer.id);
      const response = await app.inject({
        method: 'GET',
        url: `/api/reports/games/${game.id}/answers.csv`,
        headers: { cookie: trainer.cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/csv');
      expect(response.text()).toContain('Ada');
    });
  });

  describe('deleting a finished game', () => {
    it('requires the CSRF token', async () => {
      const { game } = await seedFinishedGame('CSRF-Runde', '999990', trainer.id);
      const without = await app.inject({
        method: 'DELETE',
        url: `/api/reports/games/${game.id}`,
        headers: { cookie: trainer.cookie },
      });
      expect(without.statusCode).toBe(403);
      // Still there.
      const still = await prisma.game.findUnique({ where: { id: game.id } });
      expect(still).not.toBeNull();
    });

    it('removes the game, its seats and its answers — nothing else', async () => {
      const doomed = await seedFinishedGame('Weg damit', '999991', trainer.id);
      const survivor = await seedFinishedGame('Bleibt stehen', '999992', trainer.id);

      const response = await app.inject({
        method: 'DELETE',
        url: `/api/reports/games/${doomed.game.id}`,
        headers: { cookie: trainer.cookie, 'x-csrf-token': trainer.csrf },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true });

      expect(await prisma.game.findUnique({ where: { id: doomed.game.id } })).toBeNull();
      expect(await prisma.gamePlayer.count({ where: { gameId: doomed.game.id } })).toBe(0);
      expect(await prisma.playerAnswer.count({ where: { gameId: doomed.game.id } })).toBe(0);

      // The rest of the history is untouched: other game, its answers, both quizzes.
      expect(await prisma.game.findUnique({ where: { id: survivor.game.id } })).not.toBeNull();
      expect(await prisma.playerAnswer.count({ where: { gameId: survivor.game.id } })).toBe(3);
      expect(await prisma.quiz.count()).toBe(2);
      expect(await prisma.question.count()).toBe(4);

      // And the list reflects exactly that.
      const list = await app.inject({
        method: 'GET',
        url: '/api/reports/games/finished?page=1&pageSize=10',
        headers: { cookie: trainer.cookie },
      });
      expect(list.json().total).toBe(1);
      expect(list.json().games[0].quiz.title).toBe('Bleibt stehen');
    });

    it('refuses to delete an open game', async () => {
      const open = await prisma.game.create({ data: { pin: '999993', phase: 'lobby' } });
      const response = await app.inject({
        method: 'DELETE',
        url: `/api/reports/games/${open.id}`,
        headers: { cookie: trainer.cookie, 'x-csrf-token': trainer.csrf },
      });
      expect(response.statusCode).toBe(409);
      expect(await prisma.game.findUnique({ where: { id: open.id } })).not.toBeNull();
    });

    it('answers 404 for an unknown game', async () => {
      const response = await app.inject({
        method: 'DELETE',
        url: `/api/reports/games/${'0'.repeat(32)}`,
        headers: { cookie: trainer.cookie, 'x-csrf-token': trainer.csrf },
      });
      expect(response.statusCode).toBe(404);
    });
  });
});
