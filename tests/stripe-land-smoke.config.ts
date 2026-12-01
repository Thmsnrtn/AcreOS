import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the Suite A Land note-payment smoke
 * (tests/stripe-land-smoke.spec.ts), run by
 * .github/workflows/stripe-land-smoke.yml. Same isolation doctrine
 * as the Clerk/Pax shell smokes: this config points ONLY at the
 * Land spec, and no other config's testDir/testMatch sweeps it.
 * Serial: one fixture note, one payment, one posting.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "stripe-land-smoke.spec.ts",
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
