/**
 * The one-line change of MAIN_DOMAIN in shared/brand.ts, rehearsed
 * (2026-12-21). The real module is evaluated with only that line replaced and
 * put under the real server code: links, cookies, CORS and publishable links
 * follow the new domain, and the earlier one is still accepted.
 */
import fs from "node:fs";
import path from "node:path";
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NEXT = "rangemeridian.com";
const EARLIER = "acreos.io";

/** shared/brand.ts with its MAIN_DOMAIN line set to `domain`, and nothing else touched. */
function brandWith(domain: string): typeof import("../../shared/brand") {
  const source = fs.readFileSync(path.resolve(__dirname, "../../shared/brand.ts"), "utf8");
  const moved = source.replace(/^(export const MAIN_DOMAIN: string = ")[^"]+(";)$/m, `$1${domain}$2`);
  const js = ts.transpileModule(moved, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {} as typeof import("../../shared/brand");
  new Function("exports", js)(exports);
  expect(exports.MAIN_DOMAIN).toBe(domain);
  return exports;
}

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/auth/clerkAuth", () => ({
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireFounder: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/services/founder", () => ({ isFounderIdentity: () => false }));
vi.mock("../../server/utils/auditLog", () => ({ auditFromRequest: vi.fn(), AuditActions: { AUTH_LOGIN: "auth.login", AUTH_LOGOUT: "auth.logout" } }));

const savedAppUrl = process.env.APP_URL;
beforeEach(() => {
  vi.resetModules();
  vi.doMock("../../shared/brand", () => brandWith(NEXT));
  delete process.env.APP_URL;
});
afterEach(() => {
  vi.doUnmock("../../shared/brand");
  if (savedAppUrl === undefined) delete process.env.APP_URL;
  else process.env.APP_URL = savedAppUrl;
});

describe("moving to a new main domain", () => {
  it("links and mailboxes follow", async () => {
    const { appOrigin } = await import("../../server/utils/appOrigin");
    expect(appOrigin()).toBe(`https://${NEXT}`);
    const brand = await import("../../shared/brand");
    expect(Object.values(brand.BRAND_EMAIL).every((a) => a.endsWith(`@${NEXT}`))).toBe(true);
    expect(brand.OWN_DOMAINS).toEqual([NEXT, EARLIER]);
  });

  it("knows its own hosts on both domains, and nobody else's", async () => {
    const { ownDomainOf } = await import("../../shared/brand");
    expect(ownDomainOf(NEXT)).toBe(NEXT);
    expect(ownDomainOf(`www.${NEXT}:443`)).toBe(NEXT);
    expect(ownDomainOf("Staging.AcreOS.io")).toBe(EARLIER);
    for (const h of [`not${NEXT}`, `not${EARLIER}`, `${EARLIER}.example`, "acreos-staging.fly.dev", ""]) expect(ownDomainOf(h), h).toBeNull();
  });

  it("sign-in cookies are shared across whichever of our domains was opened, and stay on the host anywhere else", async () => {
    const { createClerkProxyHandler } = await import("../../server/middleware/clerkProxy");
    const upstream = (async () => ({
      ok: true,
      status: 200,
      headers: Object.assign(new Map([["location", `https://accounts.${EARLIER}/x`]]), {
        getSetCookie: () => ["__session=abc; Path=/; Domain=clerk.example; HttpOnly"],
      }),
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;
    const app = express();
    app.use("/__clerk", rateLimit({ windowMs: 60_000, max: 1000, standardHeaders: true, legacyHeaders: false }), createClerkProxyHandler(upstream));
    const cookieFor = async (host: string) => {
      const res = await request(app).get("/__clerk/v1/client").set("Host", host);
      expect(res.headers.location, host).toBe(`https://${host}/`);
      return String(res.headers["set-cookie"]);
    };
    expect(await cookieFor(NEXT)).toMatch(/domain=\.rangemeridian\.com/);
    expect(await cookieFor(EARLIER)).toMatch(/domain=\.acreos\.io/);
    expect(await cookieFor(`not${EARLIER}`)).not.toMatch(/domain=/i);
  });

  it("signing out clears the cookies of both domains", async () => {
    const { registerAuthRoutes } = await import("../../server/auth/routes");
    const app = express();
    app.use(express.json());
    registerAuthRoutes(app);
    const res = await request(app).post("/api/auth/logout").set("Cookie", "__session=abc");
    const cleared = String(res.headers["set-cookie"]);
    expect(cleared).toContain(`Domain=.${NEXT}`);
    expect(cleared).toContain(`Domain=.${EARLIER}`);
  });

  it("CORS: the site on either domain is accepted by the deployment on ours, and by no other deployment", async () => {
    const allowed = async (appUrl: string, origin: string) => {
      vi.resetModules();
      process.env.APP_URL = appUrl;
      const { corsMiddleware } = await import("../../server/middleware/security");
      const app = express();
      app.use(corsMiddleware);
      app.get("/x", (_req, res) => { res.json({}); });
      const res = await request(app).get("/x").set("Origin", origin);
      return res.headers["access-control-allow-origin"] === origin;
    };
    // APP_URL is changed separately from the code, so both orders are covered.
    for (const appUrl of [`https://${NEXT}`, `https://${EARLIER}`]) {
      expect(await allowed(appUrl, `https://${NEXT}`), appUrl).toBe(true);
      expect(await allowed(appUrl, `https://${EARLIER}`), appUrl).toBe(true);
      expect(await allowed(appUrl, "https://evil.example"), appUrl).toBe(false);
      expect(await allowed(appUrl, `http://${EARLIER}`), appUrl).toBe(false);
    }
    expect(await allowed("https://acreos-staging.fly.dev", `https://${EARLIER}`)).toBe(false);
    expect(await allowed(`https://staging.${EARLIER}`, `https://${EARLIER}`)).toBe(false);
  });

  // 2026-12-22: the list is `publicSiteHosts` since #1644, which follows the configured address.
  it("published articles may link to either domain, whichever one is configured, and to neither from another address", async () => {
    const hosts = async (configured: string) => {
      vi.stubEnv("PUBLIC_APP_URL", configured);
      const { publicSiteHosts } = await import("../../server/services/autopilot/searchEngineSubmit");
      return publicSiteHosts();
    };
    const of = (d: string) => [d, `www.${d}`, `app.${d}`];
    expect(await hosts("")).toEqual([...of(NEXT), ...of(EARLIER)]);
    expect(await hosts(`https://${NEXT}`)).toEqual([...of(NEXT), ...of(EARLIER)]);
    expect(await hosts(`https://app.${EARLIER}`)).toEqual([...of(EARLIER), ...of(NEXT)]);
    expect(await hosts("https://staging.example")).toEqual(of("staging.example"));
    vi.unstubAllEnvs();
  });
});
