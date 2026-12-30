/**
 * Founder ruling 2026-12-15 (desk relay 7739980497, item 1): the B10 deletion
 * candidates on the legacy `notes` model are DELETED, not repaired.
 *
 * Three escrow write doors under `/api/property-tax`, none with a client
 * caller, each unable to do what it said:
 *   - `POST /escrow/setup` passed its arguments in the wrong positions, so it
 *     could not succeed;
 *   - `POST /escrow/:noteId/credit` answered `{ credited: true }` whether or
 *     not a credit was written, and credited again on every call;
 *   - `POST /escrow/:noteId/pay` took an unvalidated amount and wrote outside a
 *     transaction.
 *
 * Founder ruling 2026-12-15 (desk relay 7743840249, item 1) expanded the
 * scope: the six tax-escrow doors in `server/routes-elite-features.ts` are
 * deleted too, on the same retiring model and with no client caller —
 * `GET /api/notes/:id/tax-escrow`, `POST …/tax-escrow/enable`, `…/disable`,
 * `…/record-payment`, `GET /api/tax-escrow/portfolio-summary` and
 * `GET /api/tax-escrow/county-portal` — with the three service writers only
 * they called.
 *
 * What must NOT change: the router stays mounted, because the property-tax
 * page (`client/src/pages/property-tax.tsx`) calls its `GET /portfolio` and
 * `GET /portal`. This file pins both halves: the write doors are gone, and
 * every door the client calls still exists.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// This file walks every client source file (the population check below). Its
// cost scales with the repo, and under the coverage run it does not fit the
// suite's 30s default; a killed gate reports nothing, so the budget is declared.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("../../server/services/propertyTaxService", () => ({
  getCountyTaxPortalUrl: (state: string) => {
    h.calls.push("getCountyTaxPortalUrl");
    return `https://portal.example/${state}`;
  },
  getNoteEscrowStatus: async (noteId: number) => {
    h.calls.push("getNoteEscrowStatus");
    return noteId === 7 ? { noteId, enabled: true } : null;
  },
  getPortfolioTaxSummary: async () => {
    h.calls.push("getPortfolioTaxSummary");
    return { totalNotesWithEscrow: 0 };
  },
}));

const { default: propertyTaxRouter } = await import("../../server/routes-property-tax");

const ROOT = path.resolve(__dirname, "../..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { organization: { id: 42 } });
    next();
  });
  a.use("/api/property-tax", propertyTaxRouter);
  return a;
}

type Layer = { route?: { path: string; methods: Record<string, boolean> } };
const routes = () =>
  ((propertyTaxRouter as unknown as { stack: Layer[] }).stack ?? [])
    .filter((l) => l.route)
    .flatMap((l) => Object.keys(l.route!.methods).map((m) => `${m.toUpperCase()} ${l.route!.path}`))
    .sort();

beforeEach(() => {
  h.calls.length = 0;
});

describe("the three legacy escrow write doors are gone", () => {
  const DELETED: Array<[string, string, Record<string, unknown>]> = [
    ["post", "/api/property-tax/escrow/setup", { noteId: 7, annualPropertyTax: 1200, state: "AZ", county: "Mohave" }],
    ["post", "/api/property-tax/escrow/7/credit", {}],
    ["post", "/api/property-tax/escrow/7/pay", { amountCents: 50_000, taxYear: 2026 }],
  ];

  for (const [method, url, body] of DELETED) {
    it(`${method.toUpperCase()} ${url} is not served`, async () => {
      const res = await (request(app()) as unknown as Record<string, (u: string) => request.Test>)[method](url).send(body);
      expect(res.status).toBe(404);
      expect(h.calls).toEqual([]);
    });
  }

  it("the router registers exactly the three read doors and no write door", () => {
    expect(routes()).toEqual(["GET /escrow/:noteId", "GET /portal", "GET /portfolio"]);
  });

  it("the service functions only those doors used are deleted with them", async () => {
    const svc = await vi.importActual<Record<string, unknown>>("../../server/services/propertyTaxService");
    // Vacuity guard: the real module was read.
    expect(typeof svc.getPortfolioTaxSummary).toBe("function");
    expect(svc).not.toHaveProperty("creditMonthlyTaxEscrow");
    expect(svc).not.toHaveProperty("calculateTaxEscrow");
  });
});

describe("the six elite-features tax-escrow doors are gone", () => {
  const ELITE_DELETED = [
    "GET /api/notes/:id/tax-escrow",
    "POST /api/notes/:id/tax-escrow/enable",
    "POST /api/notes/:id/tax-escrow/disable",
    "POST /api/notes/:id/tax-escrow/record-payment",
    "GET /api/tax-escrow/portfolio-summary",
    "GET /api/tax-escrow/county-portal",
  ];

  it("registerEliteFeatureRoutes registers none of them, and no tax-escrow path at all", async () => {
    const { registerEliteFeatureRoutes } = await import("../../server/routes-elite-features");
    const registered: string[] = [];
    const recorder: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use", "all"]) {
      recorder[m] = (p: unknown) => {
        if (typeof p === "string") registered.push(`${m.toUpperCase()} ${p}`);
      };
    }
    await registerEliteFeatureRoutes(recorder as never);
    // Vacuity guard: the real registrar ran and recorded its routes.
    expect(registered.length).toBeGreaterThan(20);
    expect(registered).toContain("GET /api/bookkeeping/annual-interest-report");
    for (const r of ELITE_DELETED) expect(registered).not.toContain(r);
    // Semantic, not by name: a renamed or re-pathed escrow door fails too.
    expect(registered.filter((r) => /tax-escrow/i.test(r))).toEqual([]);
  });

  it("no server file registers a tax-escrow route", () => {
    // Population: every non-test server source file, so a door re-added in
    // ANOTHER route file fails here, not only one re-added in elite-features.
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)) files.push(p);
      }
    };
    walk("server");
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain(path.join("server", "routes-elite-features.ts"));
    const offenders: string[] = [];
    for (const f of files) {
      const src = stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"));
      for (const m of src.matchAll(/\.(?:get|post|put|patch|delete|all)\(\s*["'`]([^"'`]*tax-escrow[^"'`]*)["'`]/gi)) {
        offenders.push(`${f}: ${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the service writers only those doors called are deleted with them", async () => {
    const svc = await vi.importActual<Record<string, unknown>>("../../server/services/propertyTaxService");
    expect(typeof svc.getNoteEscrowStatus).toBe("function");
    expect(svc).not.toHaveProperty("enableTaxEscrow");
    expect(svc).not.toHaveProperty("disableTaxEscrow");
    expect(svc).not.toHaveProperty("recordTaxPaymentFromEscrow");
  });
});

describe("nothing the client calls was removed", () => {
  it("the router is still mounted at /api/property-tax", () => {
    const routesTs = stripComments(read("server/routes.ts"));
    expect(routesTs).toMatch(/app\.use\(\s*['"]\/api\/property-tax['"][^\n]*propertyTaxRouter\s*\)/);
  });

  it("every /api/property-tax URL the client names still has a door", () => {
    // Population: every client file, so a new caller of a deleted door fails here.
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(tsx?|jsx?)$/.test(e.name)) files.push(p);
      }
    };
    walk("client/src");
    expect(files.length).toBeGreaterThan(100);

    const served = routes().map((r) => r.split(" ")[1]);
    const asPattern = (p: string) => new RegExp("^" + p.replace(/:[^/]+/g, "[^/?]+") + "(?:\\?|$)");
    const found: string[] = [];
    for (const f of files) {
      const src = stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"));
      for (const m of src.matchAll(/\/api\/property-tax(\/[A-Za-z0-9_/:${}.-]*)/g)) {
        const sub = m[1].replace(/\$\{[^}]*\}/g, ":x").replace(/\/$/, "");
        found.push(sub);
        expect(served.some((p) => asPattern(p).test(sub)), `${f} calls /api/property-tax${sub}, which has no door`).toBe(true);
      }
    }
    // Vacuity guard: the property-tax page's two calls were found.
    expect(found).toEqual(expect.arrayContaining(["/portfolio", "/portal"]));
  });

  it("the client's two doors still answer", async () => {
    const a = app();
    const portal = await request(a).get("/api/property-tax/portal?state=AZ&county=Mohave");
    expect(portal.status).toBe(200);
    expect(portal.body.url).toBe("https://portal.example/AZ");
    const portfolio = await request(a).get("/api/property-tax/portfolio");
    expect(portfolio.status).toBe(200);
    expect(h.calls).toEqual(["getCountyTaxPortalUrl", "getPortfolioTaxSummary"]);
  });

  it("the read-only escrow status door is unchanged", async () => {
    const a = app();
    expect((await request(a).get("/api/property-tax/escrow/7")).status).toBe(200);
    expect((await request(a).get("/api/property-tax/escrow/8")).status).toBe(404);
    // Rewritten 2026-12-30 (was 400 for "abc"): an id that is not a loan's
    // number names no loan, and a bought note's code is not shortened to one.
    expect((await request(a).get("/api/property-tax/escrow/abc")).status).toBe(404);
    expect((await request(a).get("/api/property-tax/escrow/7af34fd6-7397-479e-9718-49aea0529c19")).status).toBe(404);
  });
});
