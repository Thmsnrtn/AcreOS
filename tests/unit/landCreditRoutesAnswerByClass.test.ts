/**
 * Census slice 21 — the land-credit routes (Land) answer a property the org
 * does not have as a 404, a fault as a 500, and report what a bulk run DID.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /api/land-credit/score/:propertyId answered every throw as a 400
 *     carrying its text: "Property not found" for a property of another org
 *     (or none), and a database fault in the driver's words.
 *   - POST /api/land-credit/bulk scored every property, then threw the
 *     `{ scored, failed }` counts away and answered `{ success: true,
 *     message: "Bulk scoring started" }` — for a run that had already
 *     finished, and identically when every property failed. Its faults were a
 *     400 carrying the text too.
 *   - GET /api/land-credit/drilldown/:propertyId answered the same
 *     not-found refusal as a 500.
 *   - A malformed :propertyId reached the property read as Number("abc").
 *
 * The router and the REAL LandCreditService run; the database is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";

const SENTINEL = "SENTINEL-l21c";
const LEAK = new RegExp(`${SENTINEL}|Failed query|select .* from|Property not found`, "i");

const h = vi.hoisted(() => ({
  findFirst: [] as Array<unknown | Error>,
  findMany: [] as unknown[],
  findManyFault: null as unknown,
  inserts: 0,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({
  db: {
    query: {
      properties: {
        findFirst: async () => {
          const next = h.findFirst.shift();
          if (next instanceof Error) throw next;
          return next ?? undefined;
        },
        findMany: async () => {
          if (h.findManyFault) throw h.findManyFault;
          return h.findMany;
        },
      },
      landCreditScores: { findMany: async () => [] },
    },
    insert: () => ({
      values: () => {
        h.inserts++;
        return Promise.resolve();
      },
    }),
  },
}));
vi.mock("../../server/services/lcsCalibrator", () => ({
  getCurrentWeights: async () => ({ weights: {}, source: "defaults" }),
}));

import landCreditRouter from "../../server/routes-land-credit";
import { landCredit } from "../../server/services/landCredit";
import { LandCreditPropertyNotFoundError } from "../../server/services/landCreditErrors";

function prop(id: number) {
  return { id, organizationId: 42, apn: `A-${id}`, state: "NM", county: "Sierra", sizeAcres: "40" };
}
function dbFault(): Error {
  return Object.assign(new Error(`Failed query: select "id" from "properties" ${SENTINEL}`), {
    cause: { code: "57P01" },
  });
}
function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { organization: unknown }).organization = { id: 42 };
    next();
  });
  a.use("/api/land-credit", landCreditRouter);
  return a;
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.findFirst = [];
  h.findMany = [];
  h.findManyFault = null;
  h.inserts = 0;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("the service refuses by class", () => {
  it("calculateCreditScore and generateScoreDrillDown throw LandCreditPropertyNotFoundError", async () => {
    const a = await landCredit.calculateCreditScore("42", "9").catch((e) => e);
    const b = await landCredit.generateScoreDrillDown("9", "42").catch((e) => e);
    for (const err of [a, b]) {
      expect(err).toBeInstanceOf(LandCreditPropertyNotFoundError);
      expect(err.propertyId).toBe("9");
    }
  });
});

describe("POST /score/:propertyId and GET /drilldown/:propertyId", () => {
  const ROUTES = [
    { name: "score", method: "post", path: (id: string) => `/api/land-credit/score/${id}` },
    { name: "drilldown", method: "get", path: (id: string) => `/api/land-credit/drilldown/${id}` },
  ] as const;

  for (const r of ROUTES) {
    it(`${r.name}: a property the org does not have → 404, no service text`, async () => {
      const res = await request(app())[r.method](r.path("9"));
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: a database fault → 500, no leak`, async () => {
      h.findFirst = [dbFault()];
      const res = await request(app())[r.method](r.path("9"));
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it.each(["abc", "0", "-1", "2.5", "1e3"])(`${r.name}: a malformed id %s → 400 before any read`, async (id) => {
      h.findFirst = [dbFault()];
      const res = await request(app())[r.method](r.path(id));
      expect(res.status).toBe(400);
      expect(h.findFirst).toHaveLength(1);
    });

    it(`${r.name}: the org's own property answers 200`, async () => {
      h.findFirst = [prop(1)];
      const res = await request(app())[r.method](r.path("1"));
      expect(res.status).toBe(200);
    });
  }
});

describe("POST /bulk reports what it did", () => {
  it("answers the counts, including the properties it could not score", async () => {
    h.findMany = [prop(1), prop(2), prop(3)];
    h.findFirst = [prop(1), dbFault(), prop(3)];
    const res = await request(app()).post("/api/land-credit/bulk");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ scored: 2, failed: 1 });
    expect(JSON.stringify(res.body)).not.toMatch(/started|success/i);
  });

  it("a run where every property failed says so", async () => {
    h.findMany = [prop(1)];
    h.findFirst = [dbFault()];
    const res = await request(app()).post("/api/land-credit/bulk");
    expect(res.body).toEqual({ scored: 0, failed: 1 });
  });

  it("a fault reading the portfolio is a 500, no leak", async () => {
    h.findManyFault = dbFault();
    const res = await request(app()).post("/api/land-credit/bulk");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("the page reports the counts, not a run that 'started'", () => {
    const page = readFileSync("client/src/pages/land-credit.tsx", "utf8");
    expect(page).not.toContain("Bulk scoring started");
    expect(page).toMatch(/onSuccess: \(\{ scored, failed \}\)/);
  });
});
