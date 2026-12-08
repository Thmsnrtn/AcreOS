/**
 * The E2E token bypass is honoured only off Fly or on acreos-staging
 * (authorization audit AUTH-7, #1099).
 *
 * `X-E2E-Auth-Token` skips Clerk and the rate limiters for whoever holds the
 * secret. The only thing keeping it off production was a comment ("must NEVER
 * be set on production") — while the customer-journey workflow documented the
 * same secret as gating "the production test-auth bypass header". Now the
 * server refuses the token on every Fly app outside E2E_TOKEN_FLY_APPS, even
 * when the secret is set there.
 *
 * Behaviour is driven through the exported entry points every consumer uses
 * (isAuthenticated / the Clerk bypass call e2eTokenAuthEnabled; the limiters
 * call isE2eTestTraffic), and the POPULATION is pinned: no other server file
 * reads the secret or the header, so a second door cannot open beside this one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The population test reads every source file in the repository.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const TOKEN = "unit-test-e2e-token-0123456789abcdef";
const saved = { token: process.env.E2E_TEST_AUTH_TOKEN, app: process.env.FLY_APP_NAME, flag: process.env.E2E_TEST_AUTH };
afterEach(() => {
  for (const [k, v] of [["E2E_TEST_AUTH_TOKEN", saved.token], ["FLY_APP_NAME", saved.app], ["E2E_TEST_AUTH", saved.flag]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const req = (token?: string) => ({ headers: token === undefined ? {} : { "x-e2e-auth-token": token } });

async function verdicts(flyApp: string | undefined) {
  delete process.env.E2E_TEST_AUTH;
  process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
  if (flyApp === undefined) delete process.env.FLY_APP_NAME;
  else process.env.FLY_APP_NAME = flyApp;
  const t = await import("../../server/auth/testAuth");
  return { auth: t.e2eTokenAuthEnabled(req(TOKEN)), traffic: t.isE2eTestTraffic(req(TOKEN)), valid: t.e2eTokenAuthValid(TOKEN) };
}

describe("AUTH-7: the token path is staging-or-local only", () => {
  it.each([
    [undefined, true],
    ["acreos-staging", true],
    ["acreos", false],
    ["acreos-prod", false],
    ["acreos-staging-pgv", false],
    ["acreos-pgbouncer", false],
  ])("FLY_APP_NAME=%s → the valid token is honoured: %s", async (app, honoured) => {
    expect(await verdicts(app)).toEqual({ auth: honoured, traffic: honoured, valid: honoured });
  });

  it("a wrong token is refused even where the path is allowed (control)", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    delete process.env.FLY_APP_NAME;
    const t = await import("../../server/auth/testAuth");
    expect(t.e2eTokenAuthEnabled(req("wrong-token-0123456789abcdef-xxxxxx"))).toBe(false);
    expect(t.isE2eTestTraffic(req())).toBe(false);
  });

  it("the allowlist is exactly staging", async () => {
    const t = await import("../../server/auth/testAuth");
    expect([...t.E2E_TOKEN_FLY_APPS]).toEqual(["acreos-staging"]);
  });

  it("no other server file reads the token secret or the header (one door)", () => {
    const root = path.resolve(__dirname, "../..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules") continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(e.name)) files.push(p);
      }
    };
    walk(path.join(root, "server"));
    expect(files.length, "population floor: the server tree was read").toBeGreaterThan(1500);
    const readers = files
      .filter((f) => /E2E_TEST_AUTH_TOKEN|x-e2e-auth-token/i.test(stripComments(fs.readFileSync(f, "utf8"))))
      .map((f) => path.relative(root, f).replace(/\\/g, "/"));
    expect(readers).toEqual(["server/auth/testAuth.ts"]);
  });
});
