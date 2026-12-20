## 2026-12-20 — The founder can prove Sentry works before launch (cloud lane)

**What changed.** The founder setup wizard's Launch step has a "Send a test event to
Sentry" button. It posts to the existing founder-only `POST /api/founder/setup/validate/sentry`,
a new case in the same switch that already tests Stripe, OpenRouter and the rest.
`sendSentryCheck()` in `server/utils/sentry.ts` sends one info-level event tagged
`acreos_sentry_check` and waits for the transport to drain.

**What it reports, and what it never claims.** Four outcomes:
- no DSN: nothing sent, and the founder is told so;
- DSN set but Sentry not started in this process: nothing sent;
- sent: the event id, with "find it in Sentry to confirm it arrived";
- queue not drained within 5s: a warning, never "ok".

Nothing in this process can see whether Sentry ACCEPTED the event, so no outcome says it did.

**Why.** The launch checklist (#1539) listed "no Sentry test route" as a launch gap.
Without it, the only proof that error tracking works is the first real production error.

**Proof.**
- `tests/unit/sentryCheckIsHonest.test.ts` drives the real setup router, the real founder
  guard and the real Sentry util, with only `@sentry/node` mocked.
- `tests/unit/sentryCheckOnLaunchStep.test.ts` parses the wizard and checks that the Launch
  step's button is for `sentry`, uses the shared handler, and shows the `sentry` result.
- 10 product mutations, all red.

**Follow-ups.**
- Once this lands, section 0 of `docs/LAUNCH-DAY-CHECKLIST.md` should drop the Sentry gap
  and point at the button.
- The client-side Sentry (`VITE_SENTRY_DSN`, starts only after cookie consent) is not
  covered by this check; it only proves the server path.
