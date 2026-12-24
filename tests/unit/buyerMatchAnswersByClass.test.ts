/**
 * Census slice 42 — the buyer-matching routes answer each refusal by CLASS.
 *
 * POST /api/ai/buyer-matching/profile and /buyer-matching/match (Wholesale:
 * matching land to buyers) recognised a refusal by
 * `error?.name === "BuyerMatchRefusal"` and answered 400 with its text. A name
 * is not a class: any error that set it was answered 400 with its own
 * message, a fault included. And a property the org does not have was a plain
 * `Error("Property <id> not found")`, which fell through to a 500.
 *
 * Now `BuyerMatchRefusal` (authored copy) → 400 with that copy;
 * `BuyerMatchPropertyNotFoundError` → 404 "Property"; anything else → 500
 * without its text. These drive the REAL router (registerAIOperationsRoutes
 * + supertest, real validateRequest) and, unless a test injects a fault, the
 * REAL BuyerMatchingAIService over a db double, so the refusals are the ones
 * the service actually throws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const ORG = 31;
const SENTINEL = "SENTINEL-bm42";

const h = vi.hoisted(() => ({
  fault: null as unknown,
  leads: [] as Array<{ id: number; organizationId: number }>,
  properties: [] as Array<Record<string, unknown>>,
}));

// 2026-12-21: these routes also ask whether the caller is limited to their assigned leads. This one is not.
vi.mock("../../server/utils/assignedLeadScope", () => ({ leadViewerForRequest: async () => ({}), assignedLeadScopeForRequest: async () => undefined }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: "user-42" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: unknown, next: () => void) => {
    req.organization = { id: ORG };
    req.organizationId = ORG;
    next();
  },
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: vi.fn().mockReturnValue(null) }));
vi.mock("../../server/services/buyerEvents", () => ({ emitBuyerMatchCreated: vi.fn() }));

// The db double answers per table. Every row it holds is this org's, so an
// org-scoped read that finds nothing is the "not this org's" case.
vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  // `leads` applies the id/org predicates the service emitted (the
  // buyerProfileFlatFieldsLand pattern), so the DEFECT-0179 ownership check
  // still decides; an unknown pinned column filters everything out.
  const COLS: Record<string, (r: { id: number; organizationId: number }) => unknown> = {
    id: (r) => r.id,
    organization_id: (r) => r.organizationId,
  };
  const selectLeads = (expr: unknown) => {
    const { sql, params } = dialect.sqlToQuery(expr as never);
    const pinned = [...sql.matchAll(/"leads"\."([a-z_]+)"\s*=\s*\$(\d+)/g)].map((m) => [m[1], params[Number(m[2]) - 1]] as const);
    return h.leads.filter((r) => pinned.every(([c, v]) => (COLS[c] ? COLS[c](r) === v : false)));
  };
  const select = () => {
    let table: any;
    const q: any = {};
    q.from = (t: unknown) => {
      table = t;
      return q;
    };
    q.where = (expr: unknown) => {
      const name = table ? getTableName(table) : "";
      const rows = name === "leads" ? selectLeads(expr) : name === "properties" ? h.properties : [];
      const p: any = Promise.resolve(rows);
      p.limit = async () => rows;
      return p;
    };
    return q;
  };
  const insert = () => ({
    values: (v: Record<string, unknown>) => {
      const row = { id: 1, ...v };
      const p: any = Promise.resolve([row]);
      p.returning = async () => [row];
      return p;
    },
  });
  return { db: { select, insert } };
});

// Real service unless a test injects a fault.
vi.mock("../../server/services/buyerMatchingAI", async (importOriginal) => {
  const real: any = await importOriginal();
  const svc = real.buyerMatchingAIService;
  return {
    ...real,
    buyerMatchingAIService: {
      createBuyerProfile: (...a: unknown[]) => (h.fault ? Promise.reject(h.fault) : svc.createBuyerProfile(...a)),
      matchPropertyToBuyers: (...a: unknown[]) => (h.fault ? Promise.reject(h.fault) : svc.matchPropertyToBuyers(...a)),
    },
  };
});

import { registerAIOperationsRoutes } from "../../server/routes-ai-operations";
import { BuyerMatchPropertyNotFoundError, BuyerMatchRefusal } from "../../server/services/buyerMatchRefusal";

function app() {
  const a = express();
  a.use(express.json());
  registerAIOperationsRoutes(a);
  return a;
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.leads = [{ id: 7, organizationId: ORG }];
  h.properties = [];
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const profile = (body: Record<string, unknown>) => request(app()).post("/api/ai/buyer-matching/profile").send(body);
const match = (propertyId: number) => request(app()).post("/api/ai/buyer-matching/match").send({ propertyId });

describe("POST /api/ai/buyer-matching/profile", () => {
  it("vacuity: the org's own lead is profiled (200) through the same route", async () => {
    const res = await profile({ leadId: 7 });
    expect(res.status).toBe(200);
  });

  it("another org's lead → 400 with the service's refusal copy (DEFECT-0179, real service)", async () => {
    const res = await profile({ leadId: 99 });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("That lead is not in this organization.");
  });

  it("an Error that only borrows the NAME is a 500, not a 400 with its text", async () => {
    h.fault = Object.assign(new Error(`relation "buyer_profiles" ${SENTINEL}`), { name: "BuyerMatchRefusal" });
    const res = await profile({ leadId: 7 });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
  });

  it("a fault → 500 without its text", async () => {
    h.fault = new Error(`connection reset ${SENTINEL}`);
    const res = await profile({ leadId: 7 });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
  });
});

describe("POST /api/ai/buyer-matching/match", () => {
  it("land the org does not hold (sold) → 400 with the offerability copy (DEFECT-0177, real service)", async () => {
    h.properties = [{ id: 12, organizationId: ORG, status: "sold" }];
    const res = await match(12);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("This property is sold — it can't be offered to buyers.");
  });

  it("a property the org does not have → 404 Property, never the id sentence (real service)", async () => {
    const res = await match(4242);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("NOT_FOUND");
    expect(JSON.stringify(res.body)).not.toContain("4242");
  });

  it("an Error that only borrows the NAME is a 500, not a 400 with its text", async () => {
    h.fault = Object.assign(new Error(`relation "buyer_profiles" ${SENTINEL}`), { name: "BuyerMatchRefusal" });
    const res = await match(12);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
  });

  it("a fault → 500 without its text", async () => {
    h.fault = new Error(`connection reset ${SENTINEL}`);
    const res = await match(12);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
  });
});

describe("the producer", () => {
  it("the real matcher throws the exported classes (one class object, not a lookalike)", async () => {
    const { buyerMatchingAIService } = await vi.importActual<typeof import("../../server/services/buyerMatchingAI")>(
      "../../server/services/buyerMatchingAI",
    );
    await expect(buyerMatchingAIService.matchPropertyToBuyers(ORG, 4242)).rejects.toBeInstanceOf(BuyerMatchPropertyNotFoundError);
    h.properties = [{ id: 12, organizationId: ORG, status: "sold" }];
    await expect(buyerMatchingAIService.matchPropertyToBuyers(ORG, 12)).rejects.toBeInstanceOf(BuyerMatchRefusal);
    await expect(buyerMatchingAIService.createBuyerProfile(ORG, { leadId: 99 } as never)).rejects.toBeInstanceOf(BuyerMatchRefusal);
  });
});
