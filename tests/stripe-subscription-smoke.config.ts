import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the subscription checkout smoke
 * (tests/stripe-subscription-smoke.spec.ts), run by
 * .github/workflows/stripe-subscription-smoke.yml. Same isolation as the
 * land and buy-and-hold smokes: this config points ONLY at its own spec.
 * Serial: one fresh account, one test payment.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "stripe-subscription-smoke.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
});
