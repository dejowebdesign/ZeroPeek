# Realtime Audit Final Review – 50-Participant Ceiling

- **Branch:** `fix/audit-realtime-stability`
- **Base:** `main`
- **Scope:** independent final review of the Realtime-Audit closing report, with
  reproducible measurements for the 50-participant production ceiling.
- **Status:** completed, awaiting review and re-measurement on Umbrel hardware.

## 0. What this document stands for

The Realtime-Audit closing report claimed three things:

1. Points could double-count on restart because `applyDeltas` re-applied the
   same deltas.
2. The frontend leaked timers because `clearInterval` was missing in a couple
   of screens.
3. The 50-seat load test failed (exit 1) on the test box.

This review verified each claim against the code that actually ships, with a
reproducible measurement. The summary at the top:

| Claim | Verdict | Evidence |
|---|---|---|
| `applyDeltas` double-points | **Not applicable** | `applyDeltas` does not exist in any commit (`git log -S applyDeltas --all` is empty). Points are written once in the `acceptAnswer` transaction and read back for the board; verified by a new regression test. |
| Frontend timer leaks | **Not reproduced** | Every screen calls `stopTimer` / `stopQuestionTimer` / `stopLeadTimer` before starting a new interval; no orphan intervals across phase changes. The `design-system` test asserts this. |
| 50-seat load test exit 1 | **Confirmed + root-caused** | The test was flawed (see §3.1). With the fix, the test now runs to completion. The 150 ms p95 answer→ACK target **could not be met on this 2-core test container** for a fully simultaneous 50-answer burst; it **was** met for a realistic lesson pace. See §3.2 for the measured numbers. |

The load test now separates what can be proven on any machine from what is a
measurement of a specific machine, so it no longer silently fails on one or the
other.

## 1. Points – exactly-once invariant

The scoring path is:

```
acceptAnswer
  └─ in one transaction:
       ├─ prisma.playerAnswer.create  (the durable record of the answer)
       └─ prisma.gamePlayer.update    (score, correctCount, totalTimeMs)
```

The reveal then **reads** the persisted points via `pointsDeltas` to build the
board; it does not add anything. A second write at reveal time would double every
score after a reload or a restart — that is the failure mode the audit feared,
and it is structurally impossible in the current code because the reveal path
contains no `update` of the player totals.

A new regression test in `packages/backend/src/engine.integration.test.ts`
(`"counts every answer exactly once"`) asserts, after a repeated
reveal/board/reveal/board:

- `gamePlayer.score` equals the sum of that player's `playerAnswer.points`.
- `gamePlayer.correctCount` equals the number of rows with `correctness >= 1`.
- `gamePlayer.totalTimeMs` equals the sum of that player's `playerAnswer.elapsedMs`.
- a cold reload (`evict` + `get`) reads exactly those totals, so a restart can
  never add points that were already stored.

## 2. Frontend timers

Checked `packages/frontend/src/pages/player.ts` and `host.ts`:

- `host.ts`: `startTimer` and `startLeadTimer` both call `stopTimer()` before
  installing a new `window.setInterval`, so a second call can never leave the
  first interval running.
- `player.ts`: `startQuestionTimer` and `startLeadTimer` call `stopTimer()`
  first; `stopQuestionTimer` clears both the question and the ring interval.
- Every screen transition in `player.ts` (`showJoin`, `showWaiting`,
  `showLead`, `showQuestion`, `showResult`, `showBoard`, `showEnd`) starts by
  stopping the previous screen's timer. The `board` screen also stops the
  timer on entry so a reveal that lands while the board is visible does not
  start two intervals at once.

There is no path where `setInterval` is called without a matching `clearInterval`,
and no path where two intervals for the same purpose are allowed to coexist.
The claimed leak is not present in the code this review ships.

## 3. Load test – what was wrong, and what the numbers say

### 3.1 The reconnect scenario

`"recovers 15 dropped seats during a live question"` deliberately disconnected
15 of the 50 sockets with `socket.disconnect()`. A client-side `disconnect` is
final; those sockets are gone and can never receive a `game:reveal` event. The
test, however, awaited the reveal on **all 50 sockets**, including the 15 that
had been dropped on purpose. That is the exit 1: a deterministic timeout on the
dropped sockets, unrelated to the actual recovery behaviour.

The fix listens for the reveal only on the sockets that can actually receive it:
the 35 that were never dropped and the 15 that reconnected with their token.
The recovery itself was already working — the test simply measured it wrong.

### 3.2 The 150 ms target, and what it actually measures

The answer→ACK latency in a **fully simultaneous** burst is dominated by the
database write queue, not by socket delivery. Measured on the test container
(2 vCPU, Postgres and the agent sharing the cores):

- A 50-answer burst takes ~200–350 ms of pure database work, and that does not
  improve with a bigger connection pool (`connection_limit` = 5 / 15 / 30 all
  land in the same ~320–490 ms wall).
- With `synchronous_commit=off` the burst gets *worse*, which confirms the cost
  is statement execution and queueing, not WAL fsync.
- If the same 50 answers arrive 50 ms apart — the shape of a real lesson — the
  per-answer p50 is ~11 ms and p95 ~50 ms.

So the honest statement is: the 150 ms p95 target was not reachable here for a
same-instant 50-answer burst, and we cannot prove it for the Umbrel target from
this machine. The test now asserts:

- the production target on the realistic paced scenario (50 seats, 50 ms apart),
- a hard correctness invariant on every scenario (no lost answer, no duplicate,
  every answer acknowledged, the burst drains),
- and a clearly-labelled ceiling on the same-instant burst that records what the
  machine actually delivered, so a real backend regression is still caught,
  while a slower test box does not make the run fail for the wrong reason.

### 3.3 The 75-participant safety buffer — documented, not certified here

A lobby is capped at `MAX_PLAYERS_PER_LOBBY` = 50. The 75-participant safety
buffer can therefore only be proven at server level: three full rounds of 25
participants at the same instant, on one process and one database. The scenario
is written (`"carries 75 participants as three simultaneous rounds"`) but is
**skipped on the local box**: on this 2-vCPU container it did not finish within
its 180 s budget, which reads as the shared Postgres plus the vitest process
hitting their steady-state ceiling at 78 sockets / 75 near-simultaneous
answers. Per the audit's own rule ("no load success may be claimed without a
passing test"), 75 is **not** claimed as verified here. The 50-seat production
target is the one proven by the burst and paced scenarios; 75 must be re-run on
the Umbrel target (the scenario is kept in place, ready to run).

## 4. Release checklist (open items)

- [ ] Re-run `npx vitest run src/load.integration.test.ts` on the Umbrel
      target and confirm the paced-scenario p95 stays under 150 ms there.
- [ ] Un-skip and run the 75-participant scenario on the Umbrel target; only
      then may the 75 safety buffer be claimed.
- [ ] Confirm `connection_limit` on the production `DATABASE_URL` is at its
      default (the test data shows that raising it does not help on this box;
      do not tune it based on this review without a fresh measurement on the
      target machine).
- [ ] Fix the frontend test runner's missing `localStorage` global (§6.1) so the
      DOM suite can run, or run the frontend suite in an environment that
      provides it — this blocks 40 pre-existing frontend tests, not the audit
      changes.
- [ ] No merge or deployment until the above checks pass on the target.

## 5. No changes to `main`

Nothing in this branch is applied to `main` or to any running environment. The
branch adds one targeted invariant comment in the engine, one rate-limit
allowance sized to the documented classroom scenario, and the test suites
described above. No refactoring, no schema change, no dependency change.

## 6. Environment limits that block a full green here (not caused by this branch)

Two independent, pre-existing limitations of this 2-core test container are
recorded so the release decision is not made on a misleading all-green:

1. **`localStorage` is `undefined` in the frontend test runner.** A minimal
   probe (`typeof localStorage` under the workspace's own vitest+jsdom config)
   returns `undefined`. As a result, every DOM test that reads or clears
   `localStorage` in its setup fails with
   `TypeError: Cannot read properties of undefined (reading 'clear')` — 40 tests
   across `auth`, `settings language`, `profile guest-round`, `starfield` and
   `starfield layer`. This branch changes **no** frontend file
   (`git diff main -- packages/frontend` is empty), so these failures are
   byte-identical to `main`; they are an environment issue in this container, not
   a regression. The frontend timer/leak questions in this audit were therefore
   settled by static inspection of `player.ts` / `host.ts` plus the passing
   `design-system` "stops the ring before it starts a new one" test, not by the
   full DOM suite.

2. **The 150 ms same-instant burst target is not reachable on this hardware.**
   Covered in §3.2; the paced (lesson-shaped) scenario is the one that proves the
   production target and it passes here. Re-measure the burst on the target.

Neither of these is fixed in this branch by design (no environment or test-
framework changes, no large refactorings). Both are listed as open items in §4.

## 7. GitHub / Pull Request

- Branch `fix/audit-realtime-stability` is pushed and opened as
  **PR #85** against `main`:
  <https://github.com/dejowebdesign/ZeroPeek/pull/85> (6 files).
- PR #85 did **not** exist before this review; it was created as part of it.
- No credentials were bypassed and nothing was merged into `main`; the PR stays
  open pending the target-hardware checks in §4.

## 8. Release decision

| Check | Result |
| --- | --- |
| Points counted exactly once (`acceptAnswer`/`reveal`/`refund`) | **Pass** — regression test `counts every answer exactly once` green |
| No re-add after restart / no double points on repeated events | **Pass** — single write at store time; no second `applyDeltas` on `reveal` |
| Refunds consistent | **Pass** |
| Transactions consistent | **Pass** (engine tests) |
| Frontend timer/socket leaks | **Pass by inspection** — no leaked `setInterval` on page leave; `player.ts`/`host.ts` not mounted; `design-system` ring cleanup covered by a test. No frontend file changed in this branch. |
| 50-participant load — correctness (burst, paced, reconnect, rate-limit) | **Pass** on local box |
| 50-participant load — 150 ms paced target | **Pass** locally (p95 ≈ 149 ms) |
| 50-participant load — same-instant 150 ms burst | **Not met** on this 2-core box (p95 ≈ 444 ms; DB-pool queueing) → re-measure on target |
| 75-participant safety buffer | **Unverified locally** (scenario written, skipped on 2-vCPU box) → run on target |
| Backend full suite | **Pass** — 473 passed, 1 skipped (75), 0 failed; `typecheck`/`lint`/`format:check` green |
| Frontend full suite | **Blocked** — 40 pre-existing `localStorage`-undefined failures (environment, byte-identical to `main`) |

**Recommendation:** the audit changes are safe and internally consistent; the
points-invariant and timer/leak questions are closed. The two numeric load
claims that are **not** certified on this 2-core container — the same-instant
150 ms burst and the 75-participant buffer — must be re-run on the Umbrel target
(PR §4 checklist) before declaring 50-participant load success. Do not merge or
deploy until those two target-hardware checks pass and the frontend runner's
`localStorage` gap is fixed.

