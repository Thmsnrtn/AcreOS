import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { payOnStripeHostedPage, expectStripePaymentAccepted } from "./stripe-hosted-page";

/**
 * SUITE A — Land note-payment smoke (browser half).
 * e2e-smoke-expansion-step0-2026-12.md §6.
 *
 * The journey this covers END-TO-END on staging: a borrower pays
 * a serviced note through its Stripe payment link, and the
 * payment POSTS to the ledger. The manual journey (2026-11-30)
 * proved the money can reach Stripe while AcreOS records
 * NOTHING — the defect cured by #924's org-scoped tenancy check
 * (verified present at the build ref). This suite exists so that
 * class can never silently return.
 *
 * Division of labor:
 * - scripts/stripe-land-smoke-fixture.mjs `setup` (workflow step
 *   before this spec): creates a FRESH serviced note in the
 *   dedicated smoke org via the product API and mints its
 *   payment link — note 71 from the walk is paid and cannot be
 *   replayed. Writes stripe-land-fixture.json.
 * - THIS spec: the public payment link only — no app session
 *   needed or used. Pays with the standard test card.
 * - fixture `verify` (workflow step after this spec): polls the
 *   API until the payment posts and asserts amount, split, and
 *   balance delta. THE LEDGER ASSERTION LIVES THERE, not here —
 *   a green browser run with no posting is a FAILED suite
 *   (the workflow runs verify with `if: !cancelled()` and its
 *   failure fails the job).
 *
 * Founder-side prerequisites are named in the fixture header;
 * the preflight below fails VISIBLY on the one this spec can
 * see (a missing/invalid fixture), never silently.
 */

const FIXTURE_PATH = process.env.STRIPE_LAND_FIXTURE || "stripe-land-fixture.json";

interface LandFixture {
  noteId: number;
  url: string;
  monthlyCents: number;
  balanceBeforeCents: number;
  base: string;
}

function readFixture(): LandFixture {
  let raw: string;
  try {
    raw = readFileSync(FIXTURE_PATH, "utf8");
  } catch {
    throw new Error(
      `STRIPE LAND SMOKE NOT CONFIGURED: fixture ${FIXTURE_PATH} missing — the setup step (scripts/stripe-land-smoke-fixture.mjs setup) did not produce it. Its own visible failure names the missing prerequisite (CLERK_SECRET_KEY CI secret, or the smoke org's one-time Connect onboarding).`,
    );
  }
  const fixture = JSON.parse(raw) as LandFixture;
  if (!fixture.url || !fixture.noteId) {
    throw new Error(`STRIPE LAND SMOKE NOT CONFIGURED: fixture is malformed (keys: ${Object.keys(fixture).join(", ")}).`);
  }
  return fixture;
}

test.describe.configure({ mode: "serial" });

test("preflight: per-run fixture exists (fresh note + minted link)", async () => {
  const fixture = readFixture();
  expect(fixture.monthlyCents, "the fresh note must carry a real monthly payment").toBeGreaterThan(0);
  expect(fixture.url, "the minted link must be a Stripe-hosted URL").toMatch(/^https:\/\//);
});

test("borrower pays the serviced note through its Stripe payment link", async ({ page }) => {
  const fixture = readFixture();
  await page.goto(fixture.url, { waitUntil: "domcontentloaded" });
  await payOnStripeHostedPage(page);
  await expectStripePaymentAccepted(page);
  // Posting assertions deliberately NOT here — see the header:
  // the workflow's verify step owns the ledger claim.
});
