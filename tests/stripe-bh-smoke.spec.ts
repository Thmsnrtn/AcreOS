import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { payOnStripeHostedPage, expectStripePaymentAccepted } from "./stripe-hosted-page";

/**
 * SUITE B — Buy-and-Hold rent-collection smoke (browser half).
 * e2e-smoke-expansion-step0-2026-12.md §6.
 *
 * The journey this covers END-TO-END on staging: a tenant pays
 * rent through a Stripe Checkout session on the landlord's
 * connected account, and the payment POSTS to the lease ledger —
 * in full (B1), in part with an exact remaining balance (B2), and
 * by the Connect webhook alone with no verify call (B3). The
 * org-146 journey (onboarding + three rents) proved these paths
 * by hand on 2026-12-01; this suite is their regression net.
 *
 * Division of labor:
 * - scripts/stripe-bh-smoke-fixture.mjs `setup` (workflow step
 *   before this spec): creates a FRESH property + active lease in
 *   the dedicated smoke org via the product API, generates its
 *   scheduled charges, and mints the B1 checkout. Writes
 *   stripe-bh-fixture.json.
 * - THIS spec: serial browser payments on the hosted Checkout
 *   pages (shared driver, tests/stripe-hosted-page.ts), shelling
 *   the fixture's interleave modes between payments — B2's
 *   checkout cannot be minted until B1 has posted, and B3's
 *   remainder does not exist until B2 has posted. Each fixture
 *   mode owns its case's LEDGER assertion and fails the test
 *   visibly when the posting is wrong; a green browser run with
 *   no posting is a FAILED suite.
 * - fixture `verify` (workflow step after this spec, runs
 *   `if: !cancelled()`): read-only re-assertion of the whole end
 *   state — the workflow owns a ledger assertion of its own.
 *
 * B3's discipline is the point of the case: after its browser
 * payment, NOTHING calls the verify endpoint — verify-b3 only
 * polls the ledger. If the webhook half of the posting rule is
 * broken, B3 goes red while B1/B2 stay green, which is exactly
 * the diagnostic split the suite exists to give.
 *
 * Founder-side prerequisites are named in the fixture header;
 * the preflight below fails VISIBLY on the one this spec can
 * see (a missing/invalid fixture), never silently.
 */

const FIXTURE_PATH = process.env.STRIPE_BH_FIXTURE || "stripe-bh-fixture.json";
const FIXTURE_SCRIPT = "scripts/stripe-bh-smoke-fixture.mjs";

interface BhFixture {
  leaseId: string;
  chargeB1Id: string;
  chargeB2Id: string;
  rentCents: number;
  b1?: { url: string; sessionId: string };
  b2?: { url: string; sessionId: string };
  b3?: { url: string; sessionId: string };
}

function readFixture(): BhFixture {
  let raw: string;
  try {
    raw = readFileSync(FIXTURE_PATH, "utf8");
  } catch {
    throw new Error(
      `STRIPE BH SMOKE NOT CONFIGURED: fixture ${FIXTURE_PATH} missing — the setup step (scripts/stripe-bh-smoke-fixture.mjs setup) did not produce it. Its own visible failure names the missing prerequisite (CLERK_SECRET_KEY CI secret, or the smoke org's one-time Connect onboarding).`,
    );
  }
  const fixture = JSON.parse(raw) as BhFixture;
  if (!fixture.leaseId || !fixture.chargeB1Id || !fixture.chargeB2Id) {
    throw new Error(`STRIPE BH SMOKE NOT CONFIGURED: fixture is malformed (keys: ${Object.keys(fixture).join(", ")}).`);
  }
  return fixture;
}

function runFixtureMode(mode: string): void {
  execFileSync("node", [FIXTURE_SCRIPT, mode], { stdio: "inherit", env: process.env });
}

test.describe.configure({ mode: "serial" });

test("preflight: per-run fixture exists (fresh lease + two charges + B1 checkout)", async () => {
  const fixture = readFixture();
  expect(fixture.rentCents, "the fresh lease must carry a real monthly rent").toBeGreaterThan(0);
  expect(fixture.b1?.url, "the B1 checkout must be a Stripe-hosted URL").toMatch(/^https:\/\//);
});

test("B1: tenant pays a full month's rent through Stripe Checkout", async ({ page }) => {
  const fixture = readFixture();
  await page.goto(fixture.b1!.url, { waitUntil: "domcontentloaded" });
  await payOnStripeHostedPage(page);
  await expectStripePaymentAccepted(page);
  // The browser-return half of the posting rule + the ledger
  // assertion live in the fixture mode, not here.
  runFixtureMode("verify-b1");
});

test("B2: tenant pays part of the next month — exact balance remains", async ({ page }) => {
  runFixtureMode("mint-b2");
  const fixture = readFixture();
  await page.goto(fixture.b2!.url, { waitUntil: "domcontentloaded" });
  await payOnStripeHostedPage(page);
  await expectStripePaymentAccepted(page);
  runFixtureMode("verify-b2");
});

test("B3: the remainder posts by webhook alone (no verify call)", async ({ page }) => {
  runFixtureMode("mint-b3");
  const fixture = readFixture();
  await page.goto(fixture.b3!.url, { waitUntil: "domcontentloaded" });
  await payOnStripeHostedPage(page);
  await expectStripePaymentAccepted(page);
  // Deliberately NO verify-endpoint call for B3: verify-b3 only
  // polls the ledger until the webhook's posting lands.
  runFixtureMode("verify-b3");
});
