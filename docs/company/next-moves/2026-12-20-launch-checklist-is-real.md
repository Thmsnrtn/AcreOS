## 2026-12-20 — The launch-day checklist describes the deploy that exists (cloud lane)

**What changed.** `docs/LAUNCH-DAY-CHECKLIST.md` was rewritten from scratch, docs only.
The old one cited three endpoints that were never built, a PagerDuty rotation, a team,
Grafana, a marketplace listing and a flyctl subcommand (`fly releases rollback`) that the
pinned flyctl does not have. Followed on launch day, it would have failed at its first
curl. The new one follows `deploy.yml` step by step, has a table saying which health route
is wrong in which direction, gives the rollback that works, and lists the monitors and
which of them actually page. Every step names the file it was checked against.

**Gaps it names (not fixed here; each is someone's next move):**
- `DEPLOY_ALERT_WEBHOOK` is unset, so every deploy run ends red and a failed deploy pages
  no one. Founder: set the secret.
- Stripe's mode shows only in the founder readiness JSON (`/api/founder/readiness`; no page renders it) and the wizard's "Test Stripe"
  button; nothing at boot. A boot refusal would break staging (production mode on test
  keys), so reading readiness after each deploy is the control. No engineering change.
- No Sentry test-event route. Engineering candidate, or accept and verify from the first
  real error.
- Prod backups do nothing until `DB_BACKUP_S3_BUCKET` is set. Founder.
- Signup is gated only in Clerk, not in the repo. Founder.
- The uptime probe records gaps but never pages; `release-watchdog` is the paging path.
- `deploy.yml`'s health-check step had a stale comment saying `min_machines_running = 0`; fixed in this PR to match `fly.toml`.

**Stale siblings flagged, not edited:** `docs/deployment-checklist.md`,
`docs/operations-runbook.md`, `docs/rollback.md`. Each wants its own rewrite or retirement.
The desk decides which.

**Also in this PR (desk-approved, header only):** `server/jobs/cmoPerformanceIngest.ts`
claimed the scheduler ran it daily at 04:00 UTC and that `scripts/cmo-ingest.ts` ran it on
demand. Neither is true: nothing registers or imports it, and the script does not exist.
The header and `docs/cmo/ARCHITECTURE.md` now say so. It is not wired, because it reads the
founder's own ad accounts and scheduling it is the founder's call. `node scripts/lint-reachability.mjs --report`
lists it as a module orphan ("nothing in production imports this file"), one of the 31
counted `moduleOrphans`. The count is a number, not a list of names, which is how a false
"scheduled daily" header sat beside it unchallenged.

**Not done:** no launch action of any kind. Nothing was set, dispatched or flipped.
