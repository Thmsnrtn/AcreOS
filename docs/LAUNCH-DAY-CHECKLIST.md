# AcreOS launch-day checklist

**Rewritten 2026-12-20** against the deploy gate, health routes and monitors that exist in
the repo today. The previous version cited endpoints that were never built
(`/api/communications/test-sms`, `/api/auth/test-email`, `/api/debug/test-sentry`), a
PagerDuty rotation, a team, Grafana, a marketplace listing and a `fly releases rollback`
subcommand that flyctl does not have. Every step below names the file it was checked
against, so the next rewrite can re-verify instead of re-trusting.

**Updated 2026-12-20, after the afternoon landings:** #1540 (Sentry test event), #1541 (the
uptime probe pages), #1542 (backup proof on the readiness page) and #1544 (env checks on the
readiness page) each closed or narrowed a section 0 row. The rows, the Stripe and backup steps,
the post-deploy Sentry step and the monitor table now describe what landed.

**Who runs this:** the founder, with the desk (Muse) reading along. AcreOS has no
on-call team. Every alert lands on the founder's phone or nowhere.

**What this document is not:** an authorization. Each launch action here — setting a
secret, flipping `DEPLOY_FROZEN`, dispatching `deploy.yml`, switching Stripe to live —
is a founder action. The prod hold stands until the founder lifts it.

---

## 0. Gaps to close before launch day (found while rewriting)

These are true today and each one would make a launch-day step lie or go red. None is
fixed by this document.

| Gap | Where | Effect today | Who |
|---|---|---|---|
| `DEPLOY_ALERT_WEBHOOK` secret unset | `deploy.yml` step "Alert spine configured"; also `release-watchdog.yml` | Every deploy run goes RED at the last step even when the deploy is healthy, and a failed deploy pages no one | Founder sets the secret (ntfy topic or Slack/Discord webhook) |
| Stripe mode is not in the boot log | The `/founder/readiness` page has a critical "Stripe in live mode" item (`server/services/launchEnvChecks.ts`, since #1544); `GET /api/founder/readiness` returns the same row as JSON; the founder setup wizard's "Test Stripe" also reports LIVE/TEST | Prod boots on `sk_test_…` without a log line. A boot-time refusal would break staging, which runs production mode on test keys, so the readiness page is the control: read it after every deploy | Founder (read it); no engineering change planned |
| ~~No Sentry test-event route~~ (server side closed by #1540) | Founder setup wizard, Launch step: "Send a test event to Sentry" (`POST /api/founder/setup/validate/sentry`, founder-only, `server/routes-setup.ts`). It sends one event tagged `acreos_sentry_check` and says it was sent, never that Sentry received it | Server: press the button, then find the event in Sentry. Client: still unproven by any check, because client Sentry starts only after cookie consent and needs `VITE_SENTRY_DSN` at build time | Founder (press it, look in Sentry); client side: verify from the first real browser error |
| Prod backups need `DB_BACKUP_S3_BUCKET` | `server/jobs/dbBackup.ts`, `server/jobs/backupRestoreVerify.ts`; shown on `/founder/readiness` as the critical item "Backups restore (proven weekly)" (`server/services/backupReadiness.ts`, since #1542) | Without it the daily backup (~07:00 UTC) and the weekly restore verify do nothing, and no GitHub workflow backs prod up. The readiness item stays incomplete until a bucket exists and a Sunday restore proof has passed within the last 8 days | Founder sets bucket + credentials |
| No signup gate in the repo | Signup is open whenever Clerk allows it; `EarlyAccessBanner` is cosmetic | "Open signups" is a Clerk dashboard setting, not a deploy | Founder, in Clerk |
| Uptime probe is dormant | `uptime-probe.yml` + `scripts/uptime-probe.sh` (every 5 min, `/api/healthz`) | Since #1541 it pages `DEPLOY_ALERT_WEBHOOK` once when prod goes down and once when it is back, and the run is red while prod is down. It does nothing until `UPTIME_PROBE_URL`/`UPTIME_PROBE_TOKEN` exist, and it cannot page without `DEPLOY_ALERT_WEBHOOK` (first row) | Founder sets the two (and the webhook) |
| Staging deploy skips until a staging app exists | `staging.yml`, gated on the `FLY_STAGING_APP` repo variable | Staging health/rollback jobs are amber-by-design if unset | Founder |
| ~~Stale comment says `min_machines 0`~~ | `deploy.yml` health-check step | Fixed in the PR that brought this checklist: the comment now matches `fly.toml` (`min_machines_running = 1` for app and worker) | Done |

---

## 1. The day before

### Secrets (founder; values never pasted into chat, the repo or #1043)
Boot refuses to start without these (`server/utils/validateEnv.ts`):
- [ ] `DATABASE_URL`
- [ ] `CLERK_SECRET_KEY`
- [ ] `FIELD_ENCRYPTION_KEY`

Production additionally enforces (`server/middleware/secretsValidation.ts`):
- [ ] `SESSION_SECRET` — present and at least 32 characters, or the process exits
- [ ] `FIELD_ENCRYPTION_KEY` — at least 64 characters (64 hex = 32 bytes), or the process exits
- [ ] If `TWILIO_ACCOUNT_SID` is set, `TWILIO_AUTH_TOKEN` must be too

Production warns (boots, but the feature is dark) on:
- [ ] `SENTRY_DSN` (server) — and `VITE_SENTRY_DSN` must be present at BUILD time for the client
- [ ] `REDIS_URL`
- [ ] `STRIPE_WEBHOOK_SECRET` — without it the billing webhook refuses every event (`server/routes-billing.ts`); see `docs/runbooks/stripe-webhook-stopped.md`
- [ ] The rest of the production-only list in `server/middleware/secretsValidation.ts` (`DOCUMENT_SIGNING_SECRET`, `INBOUND_EMAIL_*`, `CERT_SECRET`, …). Read the boot log's `MISSING (production)` and `WEAK` lines after the first deploy rather than this list.

Also, from section 0:
- [ ] `DEPLOY_ALERT_WEBHOOK` (GitHub secret)
- [ ] `DB_BACKUP_S3_BUCKET` plus its credentials (Fly secret)
- [ ] `UPTIME_PROBE_URL` / `UPTIME_PROBE_TOKEN` (GitHub)

Rotation history and procedure: `docs/runbooks/secret-rotation-history.md`.

### Stripe mode
- [ ] Decide test or live for launch. This is a founder hard-stop (pricing and billing).
- [ ] After the deploy, open `/founder/readiness` signed in as founder. Its critical
      "Stripe in live mode" item is complete only on a live key (the same row is in
      `GET /api/founder/readiness` as JSON). The setup wizard's "Test Stripe" button
      says LIVE or TEST too. No boot log line does.

### Main is green on EVERY workflow, not the three a branch runs
A push to `main` triggers far more workflows than a branch push, and `Security Scanning`
runs only on `main`. Before dispatching a deploy, list every check run for the SHA:

```bash
sha=$(gh api repos/Thmsnrtn/AcreOS/commits/main --jq .sha)
gh api "repos/Thmsnrtn/AcreOS/commits/$sha/check-runs?per_page=100" --jq '[.check_runs|group_by(.name)[]|max_by(.started_at)|select(.conclusion!="success" and .conclusion!="skipped")|"\(.name)=\(.conclusion // .status)"]'
```
- [ ] The list is empty. If it isn't, read the red run before deciding. "It was already
      red" has to be checked against the run list, not remembered.

### Backups proven, not assumed
- [ ] The last daily backup exists in the bucket, and `/founder/readiness` shows
      "Backups restore (proven weekly)" complete (a restore proof passed in the last 8 days).
- [ ] A restore drill within the quarter: `docs/runbooks/dr-drill-quarterly.md`,
      `scripts/db-restore-drill.sh`, results in `docs/runbooks/dr-drill-history.md`.
- [ ] Off-provider copy: `docs/runbooks/09-off-provider-backup-and-restore.md`.

---

## 2. Deploy (founder dispatches; nothing else triggers prod)

`deploy.yml` is `workflow_dispatch` only, with concurrency group `production-deploy`.

- [ ] Repo variable `DEPLOY_FROZEN` is not `true`. While it is `true` the deploy job is skipped.
- [ ] Dispatch **Deploy to Fly.io** from the Actions tab on `main`.

What the run does, in order — so you know what a red step means:

1. **Pre-deploy gates.** `npm run check`, schema built from the repo, vitest, `npm run build`, plus
   `ci.yml` and `security.yml`. If any fails, deploy never starts and
   "Page founder on pre-deploy gate failure" posts once to `DEPLOY_ALERT_WEBHOOK`.
2. **Baseline.** Records the currently running image so a rollback has a target.
3. **Deploy.** `flyctl deploy --remote-only --wait-timeout 600`, up to 3 attempts, app
   `acreos`. Fly runs `node scripts/migrate.mjs` as the release command BEFORE new machines
   take traffic (`fly.toml`). A failed migration fails the release; see
   `docs/runbooks/db-migration-failed.md`.
4. **Health.** `curl --fail --retry 8 https://acreos.io/api/health/live`.
5. **Migration evidence.** Surfaces the release-command output in the run log.
6. **Assess.** Three probes plus an image comparison.
7. **Auto-rollback.** Runs only when production is confirmed unhealthy and the new release was promoted.
   It runs `flyctl deploy --image <baseline>` and re-verifies with 6 retries.
8. **Ledger.** POSTs the outcome to `/api/admin/deployments`, success or failure.
9. **Notify and alert spine.** A failure notifies `DEPLOY_ALERT_WEBHOOK`. The last step goes red if
   the secret is unset (section 0).

---

## 3. Verify (first 15 minutes)

Health routes (`server/routes.ts`, `server/routes-health.ts`). Know which one lies in which direction:

| Route | Returns | Use it for |
|---|---|---|
| `/api/healthz` | Always 200 while the process answers | "Is anything listening" only |
| `/api/health` | Cached; 503 only when the database is down | Coarse public status |
| `/api/health/live` | Fresh fan-out, status only for anonymous callers | The deploy gate's check; your first curl |
| `/api/health/cached` | Fly's own health-check target (`fly.toml`, every 30s) | What Fly restarts machines on |
| `/api/health/worker-heartbeat` | Always 200; reports stale after 600s | Is the worker process running jobs |
| `/api/health/deep`, `/api/health/replica` | Founder-only | Per-dependency detail |
| `/api/version` | The deployed build SHA | Matches `main`? (`release-watchdog.yml` checks this hourly) |

There is no `/ready` route. Only the database turns `/api/health` red. Stripe, Redis, OpenAI,
Twilio, email, Lob and providers degrade inside the body without changing the status code.
So read the body, or `/api/health/deep`, rather than the status.

```bash
curl -fsS https://acreos.io/api/health/live
```
```bash
curl -fsS https://acreos.io/api/version
```
```bash
curl -fsS https://acreos.io/api/health/worker-heartbeat
```

- [ ] `/api/version` SHA equals the `main` SHA you dispatched.
- [ ] Worker heartbeat is not stale. Both `app` and `worker` process groups run with min 1 machine (`fly.toml`).
- [ ] `GET /api/founder/readiness` (JSON, signed in as founder) has no unexpected `fail`.
- [ ] `/founder/readiness` (the launch checklist page, served by `/api/founder/launch-readiness`) has no critical item incomplete.
- [ ] Sentry (server): in the founder setup wizard's Launch step, press "Send a test event to Sentry",
      then find the event (tag `acreos_sentry_check`) in the project. The button reports that it sent
      the event; only Sentry can show it arrived.
- [ ] Sentry (client): no check covers it (section 0). Confirm from the first real browser error.
- [ ] Sign in as a fresh account and walk one path per core vertical, inside your own
      walkthrough org. Send nothing outward. The automated version of this is
      `nightly-vertical-self-test.yml` (08:47 UTC, staging); confirm its last run passed.

---

## 4. Rollback

- **Automatic.** `deploy.yml` step 7 already rolls back on confirmed-unhealthy production.
- **Manual.** Redeploy the previous image. `fly releases rollback` does not exist in the
  pinned flyctl; use `flyctl deploy --image <previous image> -a acreos`. Read the image
  ref from the run's "Capture pre-deploy release baseline" step, or from `flyctl releases -a acreos`.
- **Machines wedged.** `docs/runbooks/fly-machine-failover.md`. `fly-recover.yml` is a
  one-off with hardcoded machine IDs; do not reuse it.
- **Schema.** Migrations are forward-only. Restoring data is `docs/runbooks/07-database-restore-from-snapshot.md`,
  and deleting customer data is a founder hard-stop.
- **Everything on fire.** `docs/runbooks/break-glass-card.md`; log it in `docs/runbooks/break-glass-log.md`.

---

## 5. What watches production after launch

| Monitor | Schedule | Pages? |
|---|---|---|
| `release-watchdog.yml` — `main` SHA vs `/api/version` | Hourly at :17 | Yes, via `DEPLOY_ALERT_WEBHOOK` |
| `uptime-probe.yml` — `/api/healthz`, rechecked once after 20 s | Every 5 min | Yes, on a change of state (down, then back up), via `DEPLOY_ALERT_WEBHOOK`; dormant until its two values exist |
| `daily-pulse.yml` — the founder's daily summary | 11:07 UTC | ntfy |
| `nightly-vertical-self-test.yml` — five core verticals | 08:47 UTC, staging | Yes |
| `customer-surface-monitor.yml` — customer surfaces on CI Postgres | Every 6 hours | Yes |
| `security.yml` — npm audit, CodeQL, Trivy image and filesystem | On `main` pushes | Run goes red |
| In-app daily backup and weekly restore verify | ~07:00 UTC; weekly | Only once `DB_BACKUP_S3_BUCKET` is set |

Incident playbooks: `docs/runbooks/_index.md`. Postmortems: `docs/runbooks/_postmortem-template.md`.

---

## 6. Sibling docs known to be stale (do not follow without checking)

- `docs/deployment-checklist.md` duplicates `docs/deployment.md` and predates the gated `deploy.yml`.
- `docs/operations-runbook.md` cites routes that do not exist.
- `docs/rollback.md` assumes PagerDuty and `fly releases rollback`.

Prefer this file, `docs/deployment.md` and `docs/runbooks/*`, and verify each against the
workflow before acting.
