import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright config for the Pax shell smoke (Suite C-lite,
 * tests/pax-shell-smoke.spec.ts). Mirrors tests/clerk-signin-smoke.config.ts
 * one-for-one: targets the staging deployment and runs serially — the
 * cases share one real Clerk test account, and parallel sign-ins of a
 * single account invite Clerk session churn.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "pax-shell-smoke.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: [["line"]],
  outputDir: "./pax-shell-smoke-results",
  use: {
    baseURL: process.env.PAX_SHELL_SMOKE_URL || "https://acreos-staging.fly.dev",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "pax-shell-smoke",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
