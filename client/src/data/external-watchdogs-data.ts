/**
 * The "Safety net outside the app" registry (founder decision 2026-07-28 #8):
 * the GitHub-Actions automations that keep working when AcreOS is dark, with
 * what is honestly knowable about each from inside the app and how the founder
 * arms or verifies it.
 *
 * This module is the ONE source of truth. The browser does not bundle it: the
 * Controls page (client/src/pages/founder/autopilot-control.tsx) loads the
 * served copy, /external-watchdogs.json, through the shared static-data loader
 * (client/src/lib/external-watchdogs.ts) — founder-bundle diet Slice 2 option B
 * (founder ruling #1043 7889212889). tests/unit/staticDataServedAsData.test.ts
 * pins the copy verbatim to this module, and tests/unit/breakGlassCard.test.ts
 * reads the served copy for its honesty and completeness checks.
 *
 * Regenerate the copy after editing this module:
 *   npx tsx -e 'import {EXTERNAL_WATCHDOGS} from "./client/src/data/external-watchdogs-data"; import fs from "node:fs"; fs.writeFileSync("client/public/external-watchdogs.json", JSON.stringify(EXTERNAL_WATCHDOGS, null, 2)+"\n")'
 *
 * HONESTY RULE: this app CANNOT read GitHub repo secrets, so nothing here is
 * ever shown as armed ("no green check") — each entry says exactly what is
 * knowable from here and how the founder can verify or arm it themselves.
 * Arming steps live in the break-glass card (docs/runbooks/break-glass-card.md),
 * which must ALSO exist outside the app.
 */

import { APP_ORIGIN } from "@shared/brand";

export interface ExternalWatchdogInfo {
  key: string;
  title: string;
  what: string;
  /** What is honestly knowable from inside the app — never an armed claim. */
  stateLine: string;
  /** The GitHub repo secrets that arm it (exact names). */
  secrets: string[];
  /** Copy-paste arming steps (mirrors the break-glass card). */
  how: string[];
}

export const EXTERNAL_WATCHDOGS: ExternalWatchdogInfo[] = [
  {
    key: "daily-pulse",
    title: "Daily pulse",
    what: "Pushes a one-line health text to your phone every morning (~7:07am ET), from GitHub's computers.",
    stateLine:
      "Can't verify from here — the real check is your phone: did this morning's one-liner arrive? No line means it needs NTFY_TOPIC (or GitHub Actions is having trouble).",
    secrets: ["NTFY_TOPIC"],
    how: [
      'Terminal: gh secret set NTFY_TOPIC --body "<your-private-topic>"',
      "Web: github.com/Thmsnrtn/AcreOS → Settings → Secrets and variables → Actions → New repository secret → name it exactly NTFY_TOPIC.",
      "Prove it: Actions tab → Daily Pulse → Run workflow → the line should hit your phone within a minute.",
    ],
  },
  {
    key: "uptime-probe",
    title: "Uptime probe",
    what: "Pings the site from GitHub every ~5 minutes, records real outside-in uptime, and pages your phone (DEPLOY_ALERT_WEBHOOK) once when the site goes down and once when it is back.",
    stateLine:
      "Can't verify from here — dormant until you set UPTIME_PROBE_URL and UPTIME_PROBE_TOKEN; here's how.",
    secrets: ["UPTIME_PROBE_URL", "UPTIME_PROBE_TOKEN"],
    how: [
      `Terminal: gh secret set UPTIME_PROBE_URL --body "${APP_ORIGIN}"`,
      'Terminal: gh secret set UPTIME_PROBE_TOKEN --body "<long-random-string>"',
      'Server half: fly secrets set UPTIME_PROBE_TOKEN="<the same string>" — the site refuses the probe without it.',
      "Web: github.com/Thmsnrtn/AcreOS → Settings → Secrets and variables → Actions → New repository secret (exact names above).",
      'Prove it: Actions tab → uptime-probe → Run workflow → the log must say it recorded a sample, not "probe dormant".',
    ],
  },
  {
    key: "release-watchdog",
    title: "Release watchdog",
    what: "Hourly, checks the live site is running the latest code and pages your phone if not.",
    stateLine:
      "Can't verify from here — it can't alert until you set DEPLOY_ALERT_WEBHOOK (its runs deliberately fail red until then); here's how.",
    secrets: ["DEPLOY_ALERT_WEBHOOK"],
    how: [
      'Terminal: gh secret set DEPLOY_ALERT_WEBHOOK --body "https://ntfy.sh/<your-private-topic>"',
      "Web: github.com/Thmsnrtn/AcreOS → Settings → Secrets and variables → Actions → New repository secret → name it exactly DEPLOY_ALERT_WEBHOOK.",
      'Prove it: Actions tab → Release Watchdog → Run workflow → the run should end green with "Alert spine wired".',
    ],
  },
  // ── The three quality audits ──────────────────────────────────────────────
  // Added 2026-09-05 after checking what their runs actually DID rather than
  // what their code says. The state lines below say "Can't verify from here"
  // like every other entry, and deliberately so: the app cannot read GitHub
  // secrets, so a rendered claim about how many runs were dormant would be a
  // measurement that decays into a lie the day the founder sets the secret.
  // The measurement belongs here, dated, not on the screen. All three share TARGET_URL, none of which was set:
  // desktop-feel and customer-journey exited 0 on that branch and reported
  // SUCCESS on every scheduled run since they were created; borrower-cookie
  // exited 1 and reported FAILURE. Both readings describe the CONFIGURATION
  // while looking like a verdict on the PRODUCT, which is why they belong on
  // this list — the only list in the app that says out loud which automations
  // cannot speak for themselves.
  {
    key: "desktop-feel-audit",
    title: "Desktop-feel audit",
    what: "Every 6 hours, walks the desktop viewports on the live site and checks focus rings, hover affordances and layout.",
    stateLine:
      "Can't verify from here — dormant until you set TARGET_URL, and a dormant run still reports a green check. Read the run's summary, not its badge.",
    secrets: ["TARGET_URL", "E2E_TEST_AUTH_TOKEN", "SOLENE_PAGE_SECRET"],
    how: [
      'Terminal: gh secret set TARGET_URL --body "https://<your-staging-host>"',
      "Terminal: gh secret set E2E_TEST_AUTH_TOKEN --body \"<signed token>\" — the authed viewports need it.",
      "Point it at STAGING, not production: these audits click through real flows.",
      "SOLENE_PAGE_SECRET is the pager: without it a red audit opens a GitHub issue and nothing reaches your phone.",
      'Prove it: Actions tab → Desktop-feel Audit → Run workflow → the summary must NOT say "DID NOT RUN".',
    ],
  },
  {
    key: "customer-journey-audit",
    title: "Customer-journey audit",
    what: "Every 6 hours, walks the end-to-end customer journey across every viewport on the live site.",
    stateLine:
      "Can't verify from here — same TARGET_URL as the desktop-feel audit, and the same green check while dormant.",
    secrets: ["TARGET_URL", "E2E_TEST_AUTH_TOKEN", "SOLENE_PAGE_SECRET"],
    how: [
      'Terminal: gh secret set TARGET_URL --body "https://<your-staging-host>"',
      "Web: github.com/Thmsnrtn/AcreOS → Settings → Secrets and variables → Actions → New repository secret (exact names above).",
      "SOLENE_PAGE_SECRET is the pager: without it a red audit opens a GitHub issue and nothing reaches your phone.",
      'Prove it: Actions tab → Customer Journey Audit → Run workflow → the summary must NOT say "DID NOT RUN".',
    ],
  },
  {
    key: "borrower-cookie-e2e",
    title: "Borrower statement flow",
    what: "Daily, proves a borrower can exchange their link for a session cookie and pull a statement — and that nothing else can.",
    stateLine:
      "Can't verify from here — dormant until you set TARGET_URL. Its red used to mean \u201cunconfigured\u201d; it now means the borrower flow is actually broken.",
    secrets: ["TARGET_URL", "E2E_DATABASE_URL", "BORROWER_SESSION_SECRET"],
    how: [
      'Terminal: gh secret set TARGET_URL --body "https://<your-staging-host>"',
      "Terminal: gh secret set E2E_DATABASE_URL --body \"<throwaway postgres the target also reads>\" — never the production database.",
      "Terminal: gh secret set BORROWER_SESSION_SECRET --body \"<the signing secret in use at TARGET_URL>\"",
      'Prove it: Actions tab → Borrower Cookie-Session E2E → Run workflow → the summary must NOT say "DID NOT RUN".',
    ],
  },
  {
    key: "clerk-signin-smoke",
    title: "Clerk sign-in smoke",
    what: "After each staging deploy, signs in through the real Clerk widget with a dedicated test account and proves the session works.",
    stateLine:
      "Can't verify from here — its runs fail red naming the missing secret until you set E2E_USER_EMAIL and E2E_USER_PASSWORD; here's how.",
    secrets: ["E2E_USER_EMAIL", "E2E_USER_PASSWORD"],
    how: [
      'Terminal: gh secret set E2E_USER_EMAIL --body "<staging test account email>"',
      'Terminal: gh secret set E2E_USER_PASSWORD --body "<staging test account password>"',
      "Prove it: Actions tab → Clerk Sign-In Smoke (post-deploy, staging) → Run workflow → the run should end green.",
    ],
  },
];
