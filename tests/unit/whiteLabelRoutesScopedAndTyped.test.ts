/**
 * Census slice 16 — the white-label writes answer a refusal by class, a fault
 * as a 500, and suspend only a tenant of the caller's own reseller org.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /tenants, PATCH /config and POST /tenants/:id/suspend answered EVERY
 *     throw as 400 with `err.message`: the service's two refusals came back as
 *     400s carrying its own text, and a database fault as a 400 in the
 *     driver's words.
 *   - POST /tenants/:id/suspend passed only the path id to the service, whose
 *     UPDATE named no organization of the caller's. It answered
 *     `{ success: true }` whether or not a row matched.
 *
 * The router and the REAL WhiteLabelService run. The database is faked, but
 * every WHERE the service builds is rendered to SQL with drizzle's own
 * PgDialect, so the tenancy predicate is read, not assumed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const SENTINEL = "SENTINEL-5be0";
const LEAK = new RegExp(`${SENTINEL}|Failed query|select .* from|update\\s+"|\\$\\d|already exists|not found`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  rows: [] as unknown[],
  updated: [{ id: 1 }] as unknown[],
  wheres: [] as unknown[],
  updates: 0,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => {
  const make = (result: () => unknown[]) => {
    const chain: Record<string, unknown> = {};
    for (const m of ["from", "limit", "set", "values", "returning", "orderBy"]) chain[m] = () => chain;
    chain.where = (w: unknown) => {
      h.wheres.push(w);
      return chain;
    };
    chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
      (h.fault ? Promise.reject(h.fault) : Promise.resolve(result())).then(ok, bad);
    return chain;
  };
  return {
    db: {
      select: () => make(() => h.rows),
      insert: () => make(() => [ROW]),
      update: () => {
        h.updates++;
        return make(() => h.updated);
      },
    },
  };
});

const ROW = {
  id: 1,
  tenantId: "t-1",
  organizationId: 55,
  parentOrganizationId: 7,
  brandName: "Brand",
  primaryColor: "#000000",
  accentColor: "#111111",
  supportEmail: "s@example.test",
  footerText: "f",
  features: {},
  revenueShare: {},
  limits: {},
  plan: "starter",
  billingEmail: "",
  status: "active",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
};

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.rows = [];
  h.updated = [{ id: 1 }];
  h.wheres = [];
  h.updates = 0;
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: 7 };
    (req as unknown as { organizationId: number }).organizationId = 7;
    next();
  });
  const { default: router } = await import("../../server/routes-white-label");
  a.use("/api/white-label", router);
  return a;
}

function render(w: unknown): { sql: string; params: unknown[] } {
  const q = new PgDialect().sqlToQuery(w as SQL);
  return { sql: q.sql, params: q.params };
}

function dbFault(): Error {
  return Object.assign(
    new Error(`Failed query: select "id" from "white_label_configs" where "organization_id" = $1 ${SENTINEL}`),
    { cause: { code: "57P01" } },
  );
}

describe("POST /api/white-label/tenants/:id/suspend", () => {
  it("the UPDATE names the tenant AND the caller as its parent", async () => {
    const res = await request(await app()).post("/api/white-label/tenants/55/suspend");
    expect(res.status).toBe(200);
    expect(h.wheres).toHaveLength(1);
    const { sql, params } = render(h.wheres[0]);
    expect(sql).toMatch(/"organization_id" = \$\d/);
    expect(sql).toMatch(/"parent_organization_id" = \$\d/);
    expect(sql).toMatch(/ and /i);
    expect(params).toEqual(expect.arrayContaining([55, 7]));
  });

  it("a tenant that is not this reseller's is a 404, not a reported success", async () => {
    h.updated = [];
    const res = await request(await app()).post("/api/white-label/tenants/55/suspend");
    expect(res.status).toBe(404);
    expect(res.body).not.toHaveProperty("success");
  });

  it("a non-numeric id is a 400 and nothing is written", async () => {
    const res = await request(await app()).post("/api/white-label/tenants/abc/suspend");
    expect(res.status).toBe(400);
    expect(h.updates).toBe(0);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app()).post("/api/white-label/tenants/55/suspend");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("POST /api/white-label/tenants", () => {
  it("an organization that already has a configuration is a 409 with fixed copy", async () => {
    h.rows = [ROW];
    const res = await request(await app())
      .post("/api/white-label/tenants")
      .send({ tenantOrganizationId: 55, brandName: "B" });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("That organization already has a white-label configuration.");
    expect(res.body.details).toEqual({ code: "config_exists" });
  });

  it("a new tenant is created", async () => {
    const res = await request(await app())
      .post("/api/white-label/tenants")
      .send({ tenantOrganizationId: "55", brandName: "B" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it.each([["abc"], [0], [-3], [1.5], [undefined]])("tenantOrganizationId %j is a 400", async (tenantOrganizationId) => {
    const res = await request(await app())
      .post("/api/white-label/tenants")
      .send({ tenantOrganizationId, brandName: "B" });
    expect(res.status).toBe(400);
    expect(h.wheres).toHaveLength(0);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app())
      .post("/api/white-label/tenants")
      .send({ tenantOrganizationId: 55, brandName: "B" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("PATCH /api/white-label/config", () => {
  it("no configuration for this org is a 404 with the standard copy", async () => {
    h.rows = [];
    const res = await request(await app()).patch("/api/white-label/config").send({ brandName: "B" });
    expect(res.status).toBe(404);
    expect(res.body.details).toEqual({ code: "config_missing" });
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("an existing configuration is updated", async () => {
    h.rows = [ROW];
    h.updated = [ROW];
    const res = await request(await app()).patch("/api/white-label/config").send({ brandName: "B" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app()).patch("/api/white-label/config").send({ brandName: "B" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});
