/**
 * Throwaway diagnostic: measure the engine's answer-transaction pattern
 * (create answer + update player totals) sequentially and as a concurrent
 * burst, with different connection pools. DELETE AFTER USE.
 *
 * Modes: default | pool (connection_limit=30)
 */
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

const url = process.env.DATABASE_URL!;
const mode = process.env.MODE ?? 'default';
const prisma =
  mode === 'pool'
    ? new PrismaClient({
        datasources: { db: { url: url + (url.includes('?') ? '&' : '?') + 'connection_limit=30' } },
      })
    : new PrismaClient();

/**
 * `p`-th percentile (nearest-rank) of a sample.
 *
 * `noUncheckedIndexedAccess` is on repo-wide (tsconfig.base.json), so an index
 * into `sorted` is `number | undefined`, not `number`. That is the actual cause
 * of the TS2322 here — not `Math.min()`, which returns a number. The index is
 * clamped to a valid position and the empty sample is rejected explicitly, so
 * the function can never report a percentile it did not measure.
 */
function pct(values: number[], q: number): number {
  if (values.length === 0) throw new Error('pct: empty sample, nothing measured');
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * sorted.length)));
  const value = sorted[index];
  if (value === undefined) throw new Error(`pct: no sample at index ${index}`);
  return value;
}

async function setup(n: number) {
  const game = await prisma.game.create({ data: { pin: 'bench' + randomUUID().slice(0, 6) } });
  const players = [];
  for (let i = 0; i < n; i++) {
    players.push(
      await prisma.gamePlayer.create({
        data: {
          gameId: game.id,
          nickname: `p${i}-${randomUUID().slice(0, 6)}`,
          token: randomUUID(),
        },
      }),
    );
  }
  return { game, players };
}

async function answerTransaction(
  gameId: string,
  playerId: string,
  questionId: string,
): Promise<number> {
  const start = performance.now();
  if (mode === 'create') {
    // One statement instead of a two-statement transaction: the player totals
    // are authoritative in memory; the DB row is the durable record.
    await prisma.playerAnswer.create({
      data: {
        gameId,
        playerId,
        questionId,
        answer: { value: 1 },
        correctness: 1,
        points: 100,
        elapsedMs: 1000,
        flagged: false,
      },
    });
    return performance.now() - start;
  }
  await prisma.$transaction([
    prisma.playerAnswer.create({
      data: {
        gameId,
        playerId,
        questionId,
        answer: { value: 1 },
        correctness: 1,
        points: 100,
        elapsedMs: 1000,
        flagged: false,
      },
    }),
    prisma.gamePlayer.update({
      where: { id: playerId },
      data: { score: 100, correctCount: 1, totalTimeMs: 1000 },
    }),
  ]);
  return performance.now() - start;
}

async function run(n: number): Promise<void> {
  const { game, players } = await setup(n);
  await new Promise((r) => setTimeout(r, 200)); // let pooled connections settle

  const seq: number[] = [];
  for (const p of players) seq.push(await answerTransaction(game.id, p.id, 'q0'));

  const wallStart = performance.now();
  const lat = await Promise.all(players.map((p) => answerTransaction(game.id, p.id, 'q1')));
  const wall = performance.now() - wallStart;

  console.log(
    JSON.stringify({
      n,
      mode,
      seq_p50: +pct(seq, 0.5).toFixed(1),
      seq_total: +seq.reduce((a, b) => a + b, 0).toFixed(1),
      burst_p50: +pct(lat, 0.5).toFixed(1),
      burst_p95: +pct(lat, 0.95).toFixed(1),
      burst_max: +Math.max(...lat).toFixed(1),
      burst_wall: +wall.toFixed(1),
    }),
  );
  await prisma.game.delete({ where: { id: game.id } });
}

async function main(): Promise<void> {
  for (const n of [10, 25, 50]) await run(n);
  await prisma.$disconnect();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
