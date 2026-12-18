# Journey-proof harness

The prerequisite every vertical sheet assumes (Step 0 `_platform.md` §1.1):
a declarative walk spec, a CI rehearsal runner, a staging runner, and a
record writer that puts the evidence **into the repo**.

## Layout

| File | What it is |
|---|---|
| `walk-spec.ts` | The spec format + validation. Imports nothing; erasable TS only, so the staging CLI can load specs without pulling in server code. |
| `runner.ts` | `runWalk` (executes a spec against a driver, stops at the first failure), `renderWalkRecord`, `writeWalkRecord`. |
| `drivers/realdb.ts` | CI rehearsal: real API sequence on a real database built from this repo. Route modules are imported dynamically, after the test file's mocks. |
| `drivers/realdbRehearsalHooks.ts` | Rehearsal-only routes: one offer-mail drain cycle, and a Pax stand-in that dispatches a fixed allowlist of tools through `executeTool` (no model; the observation's `via` says so). |
| `drivers/realdbResidue.ts` | After cleanup, reads EVERY org-scoped table shared/schema declares (Drizzle queries only) and returns any that still hold a walk-org row. A rehearsal asserts it empty, so a `cleanupTables` list that misses a table fails the test instead of leaving rows behind. |
| `rehearsal-persona.ts` | For walks that start in the onboarding wizard (notes, tax): returns the realdb org to the state staging's `setupOrg` hands the walk — un-onboarded, the walk user seated as owner, templates provisioned. No-op on staging. |
| `drivers/staging.ts` | Staging: HTTPS + `X-E2E-Auth-Token` + persona cookie; fresh org per run; version read from staging's own `/api/version`. |
| `specs/<vertical>.ts` | One declarative spec per vertical. `specs/index.ts` is the registry. |
| `specs/onboarding.ts` | Bar (d): one onboarding + first-run walk per business type, all fifteen (`onboarding-land`, `-notes`, `-wholesale`, `-buy-hold`, `-tax`, and `-fix-flip`, `-subdivider`, `-developer`, `-multifamily`, `-commercial`, `-str`, `-mobile-home`, `-creative-finance`, `-agent-investor`, `-hybrid`), built from one expectation table that `tests/unit/onboardingWalkSpecs.test.ts` pins to the product's own sources. Staging only. The ten registry_only walks need the FD1 staging walk-org exception (PR #1200) deployed on staging. |
| `../scripts/run-journey-walk.ts` | The staging CLI. |

## The spec format

A spec is data + leg closures. Legs use **only** the `WalkContext`
(`api`, `sql`, `check`, `store`/`get`, `note`, `sentCount`, `driver`).
A leg that imports server code directly breaks staging portability.

- **Steps** carry `id`, `title`, `kind` (`api` | `sql` | `observe` |
  `pax` | `manual`), `how`, and `mustObserve` (what PASS means, in plain
  words). `sql` steps need a `stagingRun` or `staging.mode: "manual"`.
- **Fences** are structural: `noSend`, `noRealMoney`, `stagingOnly` must
  all be true; validation rejects anything else.
- **Pax leg**: every spec has at least one `pax` step. It may be
  `blocked` (with the reason — which tools are missing) but a blocked leg
  keeps the walk PARTIAL, never a pass.
- **Simulations**: a step with `simulated: true` must carry
  `simulationNote`; the record renders it in the step AND in a
  Simulation footnotes section.
- **Realdb-manual legs**: a leg whose act cannot happen in a rehearsal at
  all (a Pax turn needs a model; a hosted Stripe page needs a browser and
  Stripe's live answer) declares `realdb: { mode: "manual", note }`. The
  rehearsal records it NOT RUN with the note and stays PARTIAL; staging
  still executes it. The leg is never dropped and never faked.
- **Job hook**: a leg that is a scheduled job rather than an API act (the
  rent cycle's late-rent trigger) reaches the job's own entry point in the
  rehearsal through `drivers/realdb-jobs.ts`, mounted as a `realdbRoutes`
  entry; on staging it is `staging.mode: "manual"` (the operator runs the
  deployed function).
- **Manual steps**: operator acts (UI-only seeding, the e-sign rail).
  The runner records them as NOT RUN and the walk stays PARTIAL. A manual
  step may `collect` values later steps need (e.g. ids of records the
  operator created); a missing value fails the walk loudly.

## Running

```bash
# CI rehearsal (the test workflow's shards already do this — realdb tests
# run wherever ACREOS_REAL_DATABASE_URL is set):
npx vitest run tests/journey/wholesale.harness.test.ts

# Pure unit tests (no database):
npx vitest run tests/journey/walk-spec.test.ts

# Staging (needs ACREOS_STAGING_E2E_TOKEN in the environment; the token is
# never printed or written to the record):
npx tsx scripts/run-journey-walk.ts --spec wholesale --check   # validate + probe /api/version
npx tsx scripts/run-journey-walk.ts --spec wholesale           # walk + write the record
npx tsx scripts/run-journey-walk.ts --spec wholesale --input txAssignment=12 --input ilAssignment=13
```

Exit codes: 0 = PASS, 2 = PARTIAL (manual step or blocked Pax leg
remains), 1 = FAIL or refused to start.

`--no-model` records every exercised Pax leg NOT RUN (by name, so the walk
is at best PARTIAL) instead of making a model turn on staging. The nightly
self-test (`.github/workflows/nightly-vertical-self-test.yml`) passes it on
its scheduled runs — no model spend on an automatic trigger — and classifies
each walk with `scripts/nightly-self-test-verdict.ts` into one PASS / PARTIAL
/ FAIL verdict per vertical (`shared/evidence/nightlySelfTest.ts`). The
founder side reads those verdicts back with `readNightlySelfTest()`
(`server/services/founder/nightlySelfTest.ts`).

## The record

`docs/evidence/<ET date>/<spec>-journey-walk.md`, with run id, ET
timestamp, deployed image SHA, and per-step observed results. The SHA is
staging's own `/api/version` answer, verbatim: today that endpoint
returns `{"sha":"unknown"}` (the build does not set `VITE_GIT_SHA`), and
the record says so rather than carrying a SHA from anywhere else.

## Adding a vertical

1. Copy `specs/wholesale.ts` as the shape; write the spec's steps from
   the vertical's walk script, keeping each step's `mustObserve` honest
   about what the leg actually checks.
2. Register it in `specs/index.ts`.
3. Add a rehearsal test next to `wholesale.harness.test.ts` (same mocks
   pattern; `describe.runIf(realDbAvailable)`).
4. Run the rehearsal in CI; run the staging CLI for the in-repo record.
5. If the vertical needs a Pax leg exercised, the tools must exist first
   — declare the leg `blocked` with the reason until they do.
