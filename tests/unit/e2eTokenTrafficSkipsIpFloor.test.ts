/**
 * The per-IP floor limiter (server/index.ts `apiIpFloorLimiter`, 1000/min per
 * client IP over all /api) exempts E2E test traffic on the staging TOKEN path
 * exactly as every sibling limiter already does — and nothing else.
 *
 * The floor's skip used to honor only the blanket local flag
 * (e2eTestAuthEnabled(), hard-disabled on Fly), omitting the token-aware
 * isE2eTestTraffic(req) path that the per-user apiLimiter, the AI limiters
 * and createRateLimiter all skip through. The P-10 k6 baseline run
 * (hidden_files/k6-slo-run-2026-12.md, diagnosis D-1) executed from a single
 * egress IP at ~5,060 req/min by construction and spent the 1000/min floor
 * in its first minute, 429-ing every authenticated endpoint for the rest of
 * the run — while the server answered p(95) 62.6 ms and health never failed.
 * For real traffic nothing changes: the floor stays 1000/min/IP, and the
 * exemption is the same token gate as the siblings — E2E_TEST_AUTH_TOKEN is
 * set on staging only, never on production, so on production
 * isE2eTestTraffic is false for every request.
 *
 * Two halves, mirroring e2eTokenTrafficSkipsUserRateLimit.test.ts and
 * rateLimitIdentityKeying.test.ts:
 *   1. population — server/index.ts itself: the floor's skip composes the
 *      production isE2eTestTraffic predicate and the cap is still 1000/min.
 *      (index.ts boots the whole server, so it cannot be imported here; the
 *      sibling population pins read it the same way.)
 *   2. behaviour — a real express-rate-limit limiter composed with the REAL
 *      production predicate imported from server/auth/testAuth, driven past
 *      its cap: a request with the valid token is never limited; one with a
 *      wrong token, or with no token configured at all (production), is.
 *      Only the cap is shrunk for the test (3 instead of 1000); the skip
 *      composition is the production one.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import request from "supertest";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { stripComments } from "../helpers/stripComments";
import { isE2eTestTraffic } from "../../server/auth/testAuth";

const TOKEN = "unit-test-e2e-token-0123456789abcdef";
const saved = { token: process.env.E2E_TEST_AUTH_TOKEN, flag: process.env.E2E_TEST_AUTH, app: process.env.FLY_APP_NAME };

beforeEach(() => {
  delete process.env.E2E_TEST_AUTH;
  // The token path serves only staging and off-Fly processes (AUTH-7), and CI
  // runners are Fly machines with an app name of their own: name the app the
  // token actually runs on rather than inherit whatever the runner is.
  process.env.FLY_APP_NAME = "acreos-staging";
});
afterEach(() => {
  if (saved.token === undefined) delete process.env.E2E_TEST_AUTH_TOKEN;
  else process.env.E2E_TEST_AUTH_TOKEN = saved.token;
  if (saved.flag === undefined) delete process.env.E2E_TEST_AUTH;
  else process.env.E2E_TEST_AUTH = saved.flag;
  if (saved.app === undefined) delete process.env.FLY_APP_NAME;
  else process.env.FLY_APP_NAME = saved.app;
});

const ROOT = resolve(__dirname, "../..");

describe("population — server/index.ts apiIpFloorLimiter", () => {
  const src = stripComments(readFileSync(resolve(ROOT, "server/index.ts"), "utf8"));
  const start = src.indexOf("const apiIpFloorLimiter");
  const end = src.indexOf('app.use("/api", apiIpFloorLimiter)');
  const block = src.slice(start, end);

  it("the floor block exists and is mounted on /api", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it("its skip honors the isE2eTestTraffic token path, like every sibling limiter", () => {
    expect(block).toContain("isE2eTestTraffic(req)");
    // The old blanket-flag-only skip is gone from the floor.
    expect(block).not.toContain("e2eTestAuthEnabled()");
  });

  it("the floor for real traffic is unchanged: 1000 per 60s per client IP", () => {
    expect(block).toContain("windowMs: 60 * 1000");
    expect(block).toContain("max: 1000");
    expect(block).toContain("ipKeyGenerator(getClientIp(req))");
  });

  it("the pre-existing /api/auth/user and /api/health skips survive", () => {
    expect(block).toContain('"/api/auth/user"');
    expect(block).toContain('"/api/health"');
  });
});

/** The floor's skip composition, with the cap shrunk so the test stays fast. */
function floorSkip(req: express.Request): boolean {
  return (
    isE2eTestTraffic(req) ||
    req.originalUrl.startsWith("/api/auth/user") ||
    req.originalUrl.startsWith("/api/health")
  );
}

async function statusesPastCap(headers: Record<string, string>): Promise<Set<number>> {
  const app = express();
  app.use(
    "/api",
    rateLimit({
      windowMs: 60 * 1000,
      max: 3,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
      skip: floorSkip,
      message: { message: "Too many requests. Please slow down and try again shortly." },
    }),
  );
  app.get("/api/dashboard/stats", (_req, res) => res.json({ ok: true }));
  const seen = new Set<number>();
  for (let i = 0; i < 6; i++) {
    const r = await request(app).get("/api/dashboard/stats").set(headers);
    seen.add(r.status);
  }
  return seen;
}

describe("behaviour — the floor's skip exempts E2E token traffic only", () => {
  it("a request carrying the valid staging token is never 429'd", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    expect(await statusesPastCap({ "x-e2e-auth-token": TOKEN })).toEqual(new Set([200]));
  });

  it("a wrong token is limited like anyone else (vacuity guard: the limiter does fire)", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    expect((await statusesPastCap({ "x-e2e-auth-token": `${TOKEN}-wrong` })).has(429)).toBe(true);
  });

  it("no token at all is limited like anyone else", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    expect((await statusesPastCap({})).has(429)).toBe(true);
  });

  it("on the production app, even a valid token with the secret set exempts nothing (AUTH-7)", async () => {
    process.env.FLY_APP_NAME = "acreos";
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    expect((await statusesPastCap({ "x-e2e-auth-token": TOKEN })).has(429)).toBe(true);
  });

  it("with no token configured (production), a presented token exempts nothing", async () => {
    delete process.env.E2E_TEST_AUTH_TOKEN;
    expect((await statusesPastCap({ "x-e2e-auth-token": TOKEN })).has(429)).toBe(true);
  });
});
