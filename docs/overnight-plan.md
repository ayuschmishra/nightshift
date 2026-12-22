# Plan: a real 6h+ unattended run against ky

Historical design, written 2026-12-22. See [Overnight run](../README.md#overnight-run) for the implemented schedule (eight slots 55 minutes apart, two reserves), two-bug rehearsal and commands.

## Goal

One night, no person watching:

- 10 to 12 real bug fixes from ky's history are undone, in `source/` only. Each undo makes at least
  one existing ky test fail.
- They land one at a time through the night, like new commits on `nightshift-target`.
- nightshift notices each one, diagnoses it (Omega on Groq), repairs it (Tirion), and verifies it.
- It survives being killed, stays inside the Groq budgets, and writes one morning report.
- The report and the README say plainly that the bugs were **seeded from ky's history** by us, not
  found in the wild.

## Candidate commits

From `git log --grep '^Fix'` on ky: commits that change runtime code under `source/` (not types
only) and come with a non-browser test. Already used and excluded: `8950864`, `ee3dec1`.

A plain `git revert` of almost all of them no longer applies, because later commits moved the code
around (only `d7f7e73` and `7b7dab8` reverse-apply cleanly). So each bug is **re-introduced by
hand** on top of today's `nightshift-target`: the smallest change that brings back the original
behaviour, kept as a patch in nightshift (never in ky). Every candidate still has to pass the gate
below; the ones that fail are dropped and the next one is used.

| # | Commit | Area | Size of fix | Test that should fail |
| --- | --- | --- | --- | --- |
| 1 | `d7f7e73` Fix empty `context` object being added to merged `json` body | `utils/merge.ts` | 4 lines, applies cleanly | `test/main.ts` |
| 2 | `8cf26e0` Fix stale array entries when merging JSON objects | `utils/merge.ts` | 2 lines | `test/main.ts` |
| 3 | `8546080` Fix UTF-8 decoding of JSON error responses | `core/Ky.ts` | 4 lines | `test/http-error.ts` |
| 4 | `fa9f6a7` Fix `context` being `undefined` in `init` hooks | `core/Ky.ts` | 3 lines | `test/context.ts` |
| 5 | `0e2501b` Fix `init` hooks receiving `undefined` for `headers` | `core/Ky.ts` | 3 lines | `test/hooks.ts` |
| 6 | `015ef95` Fix `parseJson` ignored by `response.json()` with `onDownloadProgress` | `core/Ky.ts` | 5 lines | `test/main.ts` |
| 7 | `6d06338` Fix a signal already aborted before the request begins | `core/Ky.ts` | 5 lines | `test/main.ts` |
| 8 | `99644d0` Fix progress callbacks for empty request and response bodies | `utils/body.ts` | 7 lines | `test/stream.ts` |
| 9 | `0f2de47` Fix `json` option keeping the content-type of a `Request` input | `core/Ky.ts` | 8 lines | `test/headers.ts` |
| 10 | `b4bdecc` Fix `Request` input body dropped when using `searchParams` | `core/Ky.ts` | 10 lines | `test/main.ts` |
| 11 | `cc9b5a3` Fix `replaceOption()` crashing when wrapping a single hook type | `utils/merge.ts` | 14 lines | `test/main.ts` |
| 12 | `91ea8a9` Fix a search parameter removed with `undefined` staying in the URL | `utils/merge.ts` | 14 lines | `test/main.ts` |

Reserves if some fail the gate: `e893f16` (`onDownloadProgress` dropping `url`/`redirected`/`type`,
`utils/body.ts`), `0f2e281` (stale timeout timer, `utils/timeout.ts`), `7b7dab8` (subclassed
`Request`, applies cleanly), `c6c5dbf` (`parseJson` and `response.clone().json()`).

Mix: four in `merge.ts`, six in `Ky.ts`, one in `body.ts`, so the run covers more than one file.

### Gate for each seed (run once while preparing, not at night)

On a clean `nightshift-target`, for each seed patch on its own:

1. It touches only `source/`, and `git apply --check` passes.
2. With it applied, the ky test command fails, and the failing tests are named and recorded.
3. With it reverted, the suite is green again (1562 passing).
4. It doesn't break a test belonging to another seed, so seeds don't overlap.

A seed that fails any step is dropped. The manifest records only seeds that passed.

## How the night runs

1. **Prepare (daytime, by hand).** Write the seed patches, run the gate, write
   `runs/overnight-manifest.json`: per seed, the original sha and message, the patch file, the
   files it touches, the tests it makes fail, and the upstream fixed-file hashes. All of this stays
   in nightshift.
2. **Start.** `nightshift overnight --hours 6.5`. It checks ky is clean and on `nightshift-target`,
   records the start commit, and takes the session lock.
3. **Seeding.** A "landing" schedule spreads the seeds over the first ~5 hours, for example one
   every 25 minutes with ±5 minutes of jitter. The time is fixed at start and saved in the state.
   Each landing applies one patch and commits it to `nightshift-target` with a neutral message
   ("Refactor …"), like a teammate pushing, but **only locally**. Nothing is pushed during the night.
4. **Watching.** Every 5 minutes nightshift compares ky's `HEAD` with the last commit it checked.
   A new commit, or a failing test run, starts a cycle: test → diagnose → repair → verify, and the
   tests are run before and after. A cycle works on whatever is failing, which is normally the
   newest seed.
5. **Finishing.** After the last landing, it keeps watching until everything is green or the time
   is up. Then the SonarQube scan of ky, then the morning report.

## What nightshift must change

1. **Seeder** (`src/nightshift/seeder.ts`): applies seed N to ky and commits it locally, recording
   the commit sha. It refuses if ky is dirty, on another branch, or if the patch doesn't apply. It
   is idempotent: a seed whose commit already exists is not applied again.
2. **Landing schedule**: computed once and saved in the overnight state, so a restart keeps the same
   times. Landings missed while the process was dead are applied on restart, one at a time.
3. **Change detection**: a watch loop on ky's `HEAD` plus the test result. One seed at a time: a new
   seed waits to land until the previous one is repaired, or given up after N cycles. Otherwise two
   bugs stack up and the report can't tell which fix belongs to which.
4. **Committing Tirion's fixes.** After a verified repair, nightshift commits Tirion's diff locally
   ("Fix …" by "nightshift") so the next seed starts from a clean tree, and records that sha.
   Tirion still never commits.
5. **One overnight state file** holding the schedule, each seed's status (pending, landed,
   repairing, fixed, failed), loop counts, commit shas and Groq usage. It is written atomically
   after every step and resumed after a kill, using the same lock and stale-lock rules as today.
6. **Budgets for the night.** About 12 seeds, ~2 cycles each, ~4 Groq calls per diagnosis at about
   4–5K tokens per call comes to roughly 100–120 calls and ~500K tokens, more than one model's
   daily budget. The three-model pool gives ~540K tokens and 270 requests in total. Add:
   - a per-seed cap on diagnosis calls (e.g. 6);
   - an overall token reserve that stops starting new diagnoses when under ~10% is left, so repairs
     go ahead without one;
   - pre-flight: `groq-status` must show enough budget at start, or the run refuses to start (or
     starts with diagnosis off, if asked).

   Tirion's own provider quota is the other limit: a cap per seed on Tirion calls (e.g. 3), and the
   report says so when a quota error stops repairs.
7. **Stop rules.** Keep the existing "3 cycles without a change means stuck", but per seed: a
   stuck seed is marked failed and the next one lands. If 3 seeds in a row fail, the run stops.
8. **Morning report**, built from the overnight state:
   - a line at the top: *"The 12 bugs in this run were seeded on purpose from ky's history: each
     undoes a real upstream fix in `source/`. nightshift was not told which commits or what the
     fixes were."*;
   - a timeline per seed: landed at, detected at, diagnosed by (model), repaired at, verified at,
     minutes to repair, loops;
   - per seed: verdict (match / different-but-passing / not-fixed), Tirion's diff, the upstream
     fix's diff;
   - tests at start and end, the SonarQube scan of ky at the end (with the note about its "main"
     branch), Groq usage per model, Tirion calls, restarts, and the "needs a human" list.
9. **README**: an "Overnight run" section that says the same about seeding, how to prepare and
   start it, and what is pushed afterwards (nothing until a person reviews the report).
10. **Safety.** Nothing is pushed at night; `main` is never touched; the seeds and the manifest stay
    in nightshift; at the end, ky's commit log is listed in the report so a person can push or drop
    it.
11. **Tests.** Seeder idempotence, schedule survival across restarts, one-seed-at-a-time gating,
    budget reserve, per-seed stuck handling, and a full fake night (fake clock, fake Tirion, fake
    Groq) that ends with a report covering 12 seeds. Plus one separate-process test of a kill and
    resume mid-night.

## Rehearsal before the real night

1. A 45-minute run with 3 seeds landing every 10 minutes.
2. Kill it once mid-repair and restart it.
3. Check the report against the manifest by hand.
4. Only then the 6.5-hour run.
