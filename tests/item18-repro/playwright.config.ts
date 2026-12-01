import { defineConfig, devices } from "@playwright/test";

/**
 * Dedicated config for the Item-18 repro instrument
 * (tests/item18-repro/item18-repro.spec.ts). Deliberately separate
 * from playwright.mobile.config.ts: that config's testDir is
 * tests/e2e-mobile and its suite is a PR gate — the instrument is
 * neither in that directory nor a gate, and no existing config's
 * testDir/testMatch sweeps this directory (verified at build: vitest
 * includes only *.test.*, every Playwright config pins its own
 * testDir or testMatch). The instrument runs ONLY when
 * .github/workflows/item18-repro.yml dispatches it.
 *
 * Environment contract mirrors playwright.mobile.config.ts: the
 * webServer inherits the job environment, which MUST set
 * E2E_TEST_AUTH=1, DATABASE_URL, ENCRYPTION_KEY, CLERK_SECRET_KEY
 * (dummy), VITE_CLERK_PUBLISHABLE_KEY (dummy). The e2e-mobile global
 * setup (schema push + seeded test identities) is reused as-is.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "item18-repro.spec.ts",
  globalSetup: "../e2e-mobile/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 0,
  reporter: [["list"]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:5000",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  projects: [
    { name: "iphone-14", use: { ...devices["iPhone 14"] } },
  ],
  webServer: {
    command: "npm run start",
    url: "http://localhost:5000/api/version",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
