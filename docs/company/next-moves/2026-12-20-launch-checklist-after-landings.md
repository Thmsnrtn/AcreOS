## 2026-12-20 — The launch checklist catches up with the afternoon's landings (cloud lane)

**What changed.** `docs/LAUNCH-DAY-CHECKLIST.md` (rewritten in #1539) had four section 0 rows and three steps that went stale when this afternoon's landings arrived. Each line was re-checked against the code on main `8941be850`:

- **Sentry (#1540).** The row said no test-event route exists. Now the founder setup wizard's Launch step has "Send a test event to Sentry". It calls `POST /api/founder/setup/validate/sentry` (founder-only, mounted in `server/routes.ts`). The event is tagged `acreos_sentry_check`.
  - The row is struck for the server side.
  - The client side stays open, because client Sentry starts only after cookie consent.
  - The post-deploy step now says to press the button and find the event, and to confirm the client from the first real browser error.
- **Uptime probe (#1541).** The row said the probe does not page. `scripts/uptime-probe.sh` now does three things:
  - it rechecks after `UPTIME_RETRY_SECONDS` (20 s);
  - its run is red while prod is down;
  - it pages `DEPLOY_ALERT_WEBHOOK` on a change of state.
  The row now says "dormant". The monitor table now says "Yes, on a change of state".
- **Backups (#1542).** The `/founder/readiness` page now carries the critical item "Backups restore (proven weekly)" (`BACKUP_PROOF_MAX_AGE_DAYS = 8`). The row and the "Backups proven" step point at that item.
- **Stripe mode (#1544).** The row said the live-mode check was JSON that no page renders. `/founder/readiness` now carries the critical "Stripe in live mode" item from `server/services/launchEnvChecks.ts`. The row and the Stripe step point at the page, with the JSON endpoint kept as the same row.

**Not changed.** These rows are still true on main:
- `DEPLOY_ALERT_WEBHOOK` unset;
- no signup gate;
- staging app.

No checklist line claims anything a founder has set.

**Proof.** This is a docs-only change. Each claim cites the file it was read from. No test pins this document (`git grep LAUNCH-DAY-CHECKLIST -- tests scripts` is empty).
