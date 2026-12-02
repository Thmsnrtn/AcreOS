import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the Suite B Buy-and-Hold rent smoke
 * (tests/stripe-bh-smoke.spec.ts), run by
 * .github/workflows/stripe-bh-smoke.yml. Same isolation doctrine
 * as Suite A: this config points ONLY at the BH spec, and no
 * other config's testDir/testMatch sweeps it. Serial: one lease,
 * three sequenced payments, three postings. The per-test timeout
 * is wider than Suite A's because B3's test includes the
 * fixture's webhook-posting poll (up to 180s) on top of the
 * hosted-page payment.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "stripe-bh-smoke.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 360_000,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
});
