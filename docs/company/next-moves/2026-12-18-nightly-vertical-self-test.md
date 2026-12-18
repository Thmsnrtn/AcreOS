## 2026-12-18 — The product proves itself every night: nightly vertical self-test on staging (self-operation program)

- **What.** `.github/workflows/nightly-vertical-self-test.yml` runs the journey-proof walk (`scripts/run-journey-walk.ts`) for each launch vertical — `land`, `notes`, `wholesale`, `buy-and-hold`, `tax` — against STAGING, each on a fresh dedicated org. It runs at 08:47 UTC (03:47 EST) every night, plus on demand.
  - Matrix with `fail-fast: false`, `max-parallel: 2`, a concurrency group, a timeout on every job.
  - It deploys nothing, names no production host, moves no money and sends nothing (the walk specs' own fences, and the CLI refuses any non-staging URL).
  - Permissions are read-only, except one: the preflight job may file the single standing "audit unconfigured" issue when the token is missing (the shared `audit-unconfigured` action).
- **Model spend.** Scheduled runs pass the new `--no-model` flag, so every Pax leg that would make a real model turn on staging is recorded NOT RUN by name. Those walks are therefore at best PARTIAL. This follows the 2026-12-08 direction: no model spend on an automatic trigger. A person can dispatch the workflow with `exercise_pax=true` to run the Pax legs.
- **One verdict per vertical.** `scripts/nightly-self-test-verdict.ts` classifies each walk with `shared/evidence/nightlySelfTest.ts` into `{vertical, verdict PASS/PARTIAL/FAIL, failing step, steps not run, runAt}`.
  - A manual step (UI-only seeding, the e-sign rail) is PARTIAL, and the step is named.
  - A step that needs a value only an operator knows (`collects`) is PARTIAL, naming the step and the input keys and listing every later step as not run. Today that is `wholesale` at `assignments-draft` (txAssignment, ilAssignment), and `land` and `buy-and-hold` at their payment-reference steps.
  - A walk that cannot start is a FAIL, and so is an exit code that disagrees with its record.
  - The verdict goes to the job summary, the uploaded artifact (log + evidence record + verdict JSON) and a check-run annotation.
- **How it reaches the founder.**
  - The report job reads every verdict back through `readNightlySelfTest()` (`server/services/founder/nightlySelfTest.ts`). That is the same function the founder surface should call, so the read path is exercised every night.
  - It writes one table for all verticals.
  - On a scheduled FAIL, or when the verdicts cannot be read back, it pages `DEPLOY_ALERT_WEBHOOK` (the release watchdog's alert spine) once.
  - Nothing is written into production from CI: no new endpoint, no table.
- **Gates.**
  - `tests/unit/nightlyVerticalSelfTest.test.ts` parses the workflow. The matrix must equal the launch verticals derived from the spec registry crossed with business-type maturity (floor 5). It also checks: the run is scheduled; the cron minute is not :00 or :30 and no other workflow uses it; there is no deploy, release or push step; every URL is staging; permissions are read-only except the one grant; only the reused secrets appear; `--no-model` is on unless a person dispatches.
  - `tests/unit/nightlySelfTestVerdict.test.ts` classifies records rendered by the real runner, and the real staging driver's operator-input stop.
  - `server/services/founder/nightlySelfTest.test.ts` covers the reader.
  - Mutations, each red and then restored: dropping `tax` from the matrix; adding a `fly deploy` step; `contents: write`; a production URL; `--no-model` removed; a cron on :41; the operator-input branch removed; the exit/record consistency check removed; the reader dropping verdict-less jobs; the reader reading an all-skipped run as measured; `withModelLegsAsManual` made an identity.
- **Founder steps.**
  1. Make sure the Actions secret `E2E_TEST_AUTH_TOKEN` is set to staging's test-auth token. It is the same secret `customer-journey-audit.yml` reads. Until it is set, every run says DID NOT RUN, and one standing issue is filed.
  2. Optional: set `DEPLOY_ALERT_WEBHOOK` if it is not already set, so a FAIL pages your phone.
  3. For the founder-side read in production, the GitHub connection (Controls → Connections → GitHub) needs a token that can read Actions runs and check-run annotations on the repository.
- **Not done / next.**
  - Wire `readNightlySelfTest()` into the Letter (`server/services/founderBriefing.ts`), which another builder owns. Until then its only caller is the workflow's report job.
  - Each run leaves five walk orgs on staging, because the driver never deletes them. A staging sweep of walk orgs older than N days is worth adding.
  - Not verified: a live run. No staging token was available in this session; `--check` reached staging.
