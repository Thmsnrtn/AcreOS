/**
 * Absolute AcreOS URLs are built on configuration, never on the request's
 * Host or Origin header.
 *
 * A URL built from `${req.protocol}://${req.get("host")}` takes its origin
 * from whoever sent the request. Where it is a Stripe Checkout success/cancel
 * URL, an OAuth redirect URI, a team invite link or a borrower portal link
 * carrying an access token, a forged Host makes AcreOS mint a link to
 * someone else's origin. Risk-auth audit AUTH-8 (#1099) set the rule for
 * shared deal links; the G-1 internal review (2026-12-08) found 21 other
 * sites in 10 route files building links from the header (23 reads, measured).
 *
 * This file pins three things:
 *
 *   1. THE POPULATION. Every read of a request Host / Origin /
 *      X-Forwarded-Host header — any receiver, any of the equivalent
 *      spellings (`.get("host")`, `.header("Origin")`, `.headers.host`,
 *      `.headers["x-forwarded-host"]`, `req.hostname`, a destructure from
 *      `.headers`) — anywhere in `server/` must sit in a file listed in
 *      ALLOWED, with exactly the listed count and a reason. Each listed file
 *      reads the header for routing, CORS, proxying or a webhook signature,
 *      never to build a link. A new read anywhere is red; so is a new read in
 *      a listed file.
 *   2. THE SHAPES. A canary per spelling proves the scanner still matches it,
 *      and a comment-only canary proves comments are not counted.
 *   3. BEHAVIOUR. `appOrigin` keeps a verified white-label domain only for
 *      the organization that owns it, and a real route answering a forged
 *      Host returns a URL on APP_URL.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

/** Every file allowed to read a request host/origin header, how many times,
 * and why none of those reads builds a link. */
const ALLOWED: Record<string, { count: number; reason: string }> = {
  "server/index.ts": { count: 1, reason: "canonical-host 301 redirect: compares the Host, builds the target on a fixed origin" },
  "server/middleware/clerkProxy.ts": { count: 1, reason: "Clerk frontend-API proxy forwards the public host to Clerk" },
  "server/middleware/customDomainRouter.ts": { count: 2, reason: "resolves a tenant by custom domain (lookup key, not a link)" },
  "server/middleware/white-label-domain.ts": { count: 1, reason: "resolves the white-label config by domain; only an ACTIVE match is exposed (WhiteLabelOrgInfo.domain)" },
  "server/middleware/security.ts": { count: 1, reason: "CORS: checks the Origin header against the allowlist" },
  "server/middleware/telemetry.ts": { count: 1, reason: "span attribute http.host (observability, not a link)" },
  "server/middleware/twilioSignature.ts": { count: 4, reason: "Twilio signature check must rebuild the exact URL Twilio called" },
  "server/services/comms/providers/twilio.ts": { count: 2, reason: "Twilio signature check must rebuild the exact URL Twilio called" },
};

const HEADER = `["'\`](?:host|origin|x-forwarded-host)["'\`]`;
const HOST_READ = new RegExp(
  [
    `\\.\\s*(?:get|header)\\s*\\(\\s*${HEADER}\\s*\\)`,
    `\\.\\s*headers\\s*(?:\\.\\s*(?:host|origin)\\b|\\[\\s*${HEADER}\\s*\\])`,
    `\\breq(?:uest)?\\s*\\.\\s*(?:hostname|host)\\b`,
    `\\{[^{}]*\\b(?:host|origin)\\b[^{}]*\\}\\s*=\\s*[\\w.]*\\.\\s*headers\\b`,
  ].join("|"),
  "gi",
);

function countReads(source: string): number {
  return stripComments(source).match(HOST_READ)?.length ?? 0;
}

function serverFiles(dir = path.join(ROOT, "server")): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...serverFiles(p));
    else if (/\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("host/origin header reads: the population", () => {
  const files = serverFiles();
  const counts = new Map<string, number>();
  for (const f of files) {
    const n = countReads(fs.readFileSync(f, "utf8"));
    if (n > 0) counts.set(path.relative(ROOT, f), n);
  }

  it("reads the whole of server/ (floor)", () => {
    expect(files.length).toBeGreaterThan(1500);
  });

  it("no file outside ALLOWED reads a request host/origin header", () => {
    const outside = [...counts.entries()].filter(([f]) => !(f in ALLOWED)).map(([f, n]) => `${f} (${n})`);
    expect(outside, "build the URL with appOrigin() from server/utils/appOrigin.ts").toEqual([]);
  });

  it.each(Object.entries(ALLOWED))("%s reads exactly its listed count", (file, { count }) => {
    // Vacuity per member: a listed file that stopped matching is a parser
    // that stopped reading it, or a read that went away — lower or remove
    // the entry either way.
    expect(counts.get(file) ?? 0).toBe(count);
  });
});

describe("host/origin header reads: the scanner's shapes", () => {
  it.each([
    [`const h = req.get("host");`],
    [`const h = req.get('Host');`],
    ["const h = request.header(`origin`);"],
    [`const h = req.headers.host;`],
    [`const h = r.headers.origin;`],
    [`const h = req.headers["x-forwarded-host"];`],
    [`const h = ctx.req.headers['HOST'];`],
    [`const h = req.hostname;`],
    [`const { host, origin } = req.headers;`],
    ["const u = `${req.protocol}://${req.get(\"host\")}/x`;"],
  ])("matches %s", (src) => {
    expect(countReads(src)).toBe(1);
  });

  it("does not count a comment that names the pattern", () => {
    expect(countReads(`// was: \`\${req.protocol}://\${req.get("host")}\`\n/* req.headers.origin */\nconst x = 1;`)).toBe(0);
  });
});

describe("appOrigin", () => {
  const saved = process.env.APP_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = saved;
  });

  it("uses APP_URL, trimmed, and falls back to the production app origin", async () => {
    const { appOrigin } = await import("../../server/utils/appOrigin");
    process.env.APP_URL = "https://staging.acreos.example/";
    expect(appOrigin()).toBe("https://staging.acreos.example");
    delete process.env.APP_URL;
    // 2026-12-21: was the app. host, which has no DNS; the fallback is now the main address.
    const { APP_ORIGIN } = await import("../../shared/brand");
    expect(appOrigin()).toBe(APP_ORIGIN);
  });

  it("keeps a verified white-label domain only for the organization that owns it", async () => {
    const { appOrigin } = await import("../../server/utils/appOrigin");
    process.env.APP_URL = "https://app.acreos.example";
    const req = { whiteLabelOrg: { orgId: 7, brandName: "B", primaryColor: "#000", domain: "brand.example" } };
    expect(appOrigin(req, 7)).toBe("https://brand.example");
    expect(appOrigin(req, 8)).toBe("https://app.acreos.example");
    expect(appOrigin(req)).toBe("https://app.acreos.example");
    expect(appOrigin({ whiteLabelOrg: null }, 7)).toBe("https://app.acreos.example");
  });
});

// ── a real middleware and a real route, answering a forged Host ─────────────

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: "u1" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: 7 };
    next();
  },
}));
vi.mock("../../server/services/googleCalendarSync", () => ({
  getGoogleOAuthUrl: (redirectUri: string, state: string) =>
    `https://accounts.example/o/oauth2/auth?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
}));
vi.mock("../../server/services/whiteLabelService", () => ({
  whiteLabelService: {
    resolveFromDomain: async (host: string) =>
      host === "brand.example"
        ? { organizationId: 7, brandName: "Brand", logoUrl: undefined, primaryColor: "#000", status: "active" }
        : null,
  },
}));

describe("end to end: a forged Host header does not reach a minted URL", () => {
  beforeEach(() => {
    process.env.APP_URL = "https://app.acreos.example";
  });

  async function appWithRealMiddleware() {
    const { whiteLabelDomainMiddleware } = await import("../../server/middleware/white-label-domain");
    const { registerPlatformFeatureRoutes } = await import("../../server/routes-platform-features");
    const a = express();
    a.use(whiteLabelDomainMiddleware);
    registerPlatformFeatureRoutes(a);
    return a;
  }

  it("the Google OAuth redirect URI is on APP_URL whatever the Host says", async () => {
    const a = await appWithRealMiddleware();
    for (const host of ["evil.example", "brand.example"]) {
      const res = await request(a).get("/api/integrations/google/connect").set("Host", host);
      expect(res.status).toBe(200);
      const redirect = new URL(res.body.url).searchParams.get("redirect_uri");
      expect(redirect).toBe("https://app.acreos.example/api/integrations/google/callback");
    }
  });

  it("the white-label middleware exposes a domain only for an ACTIVE registered host", async () => {
    const { whiteLabelDomainMiddleware } = await import("../../server/middleware/white-label-domain");
    const { appOrigin } = await import("../../server/utils/appOrigin");
    async function originFor(host: string, orgId: number) {
      const req: any = { headers: { host } };
      await whiteLabelDomainMiddleware(req, {} as any, () => {});
      return appOrigin(req, orgId);
    }
    expect(await originFor("brand.example:443", 7)).toBe("https://brand.example");
    expect(await originFor("evil.example", 7)).toBe("https://app.acreos.example");
    expect(await originFor("brand.example", 8)).toBe("https://app.acreos.example");
  });
});
