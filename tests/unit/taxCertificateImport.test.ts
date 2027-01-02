/**
 * Tax certificates — the single create and the bulk CSV import share ONE rule
 * (server/services/tax/createTaxCertificate.ts), over HTTP with the real
 * routes and the real rule; the database is an in-memory fake that records
 * every write, which transaction it belonged to, and what committed.
 *
 *   1. The single create answers exactly as it did before the extraction:
 *      computed deadline (FL), no redemption (NC → deed_obtained, nothing on
 *      the calendar), no encoded rule (refused with the needs, or recorded
 *      from the operator's deadline + source), deadline before sale, a
 *      deadline without its source, the natural-key collision.
 *   2. Preview judges every row and WRITES NOTHING.
 *   3. Import: any bad row, a duplicate within the file, or a duplicate of one
 *      of the ORG'S certificates refuses the whole file and writes nothing; a
 *      certificate in ANOTHER org is not a duplicate (the query is org-scoped).
 *   4. A valid import inserts every row in ONE transaction, registers each
 *      expiry inside it, and announces cert.acquired only after commit; a
 *      failure inside the transaction writes and announces nothing.
 *   5. Population: the three create routes reach the shared rule, and no
 *      other server file inserts a certificate or computes a deadline except
 *      the known, named paths — so the rule cannot drift into two copies.
 */
import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Walks the server tree through a shared helper; the coverage run does not fit it in 30s.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => {
  const ops: string[] = [];
  return {
    org: { id: 41 },
    user: { id: "u-41" },
    /** Every event in order: insert:<table>@<db|tx>, tx:begin/commit/rollback, expiry@<executor>, emit:<id>. */
    ops,
    /** Rows durably written (direct inserts, or a transaction's inserts once it commits). */
    committed: [] as Array<Record<string, unknown>>,
    /** Certificates already stored, across organizations. */
    existing: [] as Array<{ organizationId: number; state: string; county: string; apn: string; saleDate: string }>,
    /** Make the Nth tax_certificates insert (1-based, counted per test) throw this message. */
    failInsert: null as null | { at: number; message: string },
    inserts: 0,
    registerRedemptionExpiry: vi.fn(async (executor: { __name: string }, _a: unknown) => { ops.push(`expiry@${executor.__name}`); }),
    deadlineRuleFor: vi.fn(async (_org: number, _c: unknown, source: string, operatorSource?: string) =>
      source === "operator_entered" ? { kind: "county_record", source: operatorSource } : { kind: "preliminary_state_rule", state: "XX", citation: null, note: "test" }),
    emitCertAcquired: vi.fn((c: { id: string }) => { ops.push(`emit:${c.id}`); }),
  };
});

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: any, next: any) => { req.user = h.user; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = h.org; req.organizationId = h.org.id; next(); } }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/certificateEvents", () => ({ emitCertAcquired: h.emitCertAcquired, emitCertRedeemed: vi.fn() }));
vi.mock("../../server/services/tax/taxEvents", () => ({ registerRedemptionExpiry: h.registerRedemptionExpiry, deadlineRuleFor: h.deadlineRuleFor }));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const { PgDialect: Dialect } = await import("drizzle-orm/pg-core");
  const dialect = new Dialect();

  /** Read `organization_id = $n` out of the rendered WHERE: present → filter by it; absent → every org's rows. */
  const selectFrom = (where: unknown) => {
    const q = dialect.sqlToQuery(where as never);
    const m = /"organization_id" = \$(\d+)/.exec(q.sql);
    const org = m ? (q.params[Number(m[1]) - 1] as number) : null;
    const apns = new Set(q.params.filter((p) => typeof p === "string"));
    return h.existing.filter((r) => (org === null || r.organizationId === org) && apns.has(r.apn));
  };

  const executor = (name: "db" | "tx", pending: Array<Record<string, unknown>> | null) => ({
    __name: name,
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => ({
        returning: async () => {
          const t = getTableName(table as never);
          h.ops.push(`insert:${t}@${name}`);
          if (t === "tax_certificates") {
            h.inserts++;
            if (h.failInsert && h.failInsert.at === h.inserts) throw new Error(h.failInsert.message);
          }
          const row = { id: `cert-${h.inserts}`, ...v, redeemedAt: null, redeemedAmountCents: null };
          (pending ?? h.committed).push({ table: t, ...row });
          return [row];
        },
      }),
    }),
    select: () => ({ from: () => ({ where: async (w: unknown) => selectFrom(w) }) }),
  });

  const db = {
    ...executor("db", null),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      h.ops.push("tx:begin");
      const pending: Array<Record<string, unknown>> = [];
      try {
        const out = await fn(executor("tx", pending));
        h.committed.push(...pending);
        h.ops.push("tx:commit");
        return out;
      } catch (err) {
        h.ops.push("tx:rollback");
        throw err;
      }
    },
  };
  return { db, pool: {} };
});

import { registerTaxCertificateRoutes } from "../../server/routes-tax-certificates";

const app = () => {
  const a = express();
  a.use(express.json({ limit: "5mb" }));
  registerTaxCertificateRoutes(a);
  return a;
};

const fl = (apn: string, extra: Record<string, unknown> = {}) => ({
  state: "FL", county: "Polk", apn, saleType: "lien", saleDate: "2024-06-01", purchaseAmountCents: 120_000, bidDownRateBps: 1_425, ...extra,
});
const certsWritten = () => h.committed.filter((r) => r.table === "tax_certificates");
const writesAttempted = () => h.ops.filter((o) => o.startsWith("insert:") || o.startsWith("tx:") || o.startsWith("expiry"));

beforeEach(() => {
  h.ops.length = 0;
  h.committed.length = 0;
  h.existing.length = 0;
  h.failInsert = null;
  h.inserts = 0;
  h.registerRedemptionExpiry.mockClear();
  h.deadlineRuleFor.mockClear();
  h.emitCertAcquired.mockClear();
});

// ─── 1. the single create, unchanged ────────────────────────────────────────

describe("POST /api/tax-certificates — the single create answers as it always did", () => {
  it("computes the deadline from the encoded rule (FL, 24 months), registers the expiry, then announces", async () => {
    const res = await request(app()).post("/api/tax-certificates").send({ ...fl("A-1"), state: "fl" });
    expect(res.status).toBe(201);
    expect(res.body.certificate).toMatchObject({
      organizationId: 41, state: "FL", apn: "A-1", redemptionDeadline: "2026-06-01", deadlineSource: "computed_preliminary", status: "active", notes: null,
    });
    expect(h.ops).toEqual(["insert:tax_certificates@db", "expiry@db", "emit:cert-1"]);
    expect(h.registerRedemptionExpiry.mock.calls[0][1]).toMatchObject({ organizationId: 41, certificateId: "cert-1", date: "2026-06-01", recordedBy: "u-41" });
    expect(h.deadlineRuleFor).toHaveBeenCalledWith(41, { state: "FL", county: "Polk", saleDate: "2024-06-01", deadline: "2026-06-01" }, "computed_preliminary", undefined);
  });

  it("a no-redemption state (NC) records the deed: sale date as deadline, deed_obtained, nothing on the calendar", async () => {
    const res = await request(app()).post("/api/tax-certificates").send({ ...fl("N-1"), state: "NC", saleType: "deed" });
    expect(res.status).toBe(201);
    expect(res.body.certificate).toMatchObject({ state: "NC", redemptionDeadline: "2024-06-01", status: "deed_obtained", deadlineSource: "computed_preliminary" });
    expect(h.registerRedemptionExpiry).not.toHaveBeenCalled();
    expect(h.ops).toEqual(["insert:tax_certificates@db", "emit:cert-1"]);
  });

  it("a state with no encoded rule and no operator deadline is refused with what it needs; nothing is written", async () => {
    const res = await request(app()).post("/api/tax-certificates").send({ ...fl("O-1"), state: "oh" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: "BAD_REQUEST",
      message: "RangeMeridian has no encoded redemption rule for OH, so it cannot compute the deadline and will not guess one. Enter the deadline from the county's records, with its source.",
      details: { needs: ["redemptionDeadline", "redemptionDeadlineSource"] },
      statusCode: 400,
    });
    expect(writesAttempted()).toEqual([]);
    expect(h.emitCertAcquired).not.toHaveBeenCalled();
  });

  it("a state with no encoded rule records the operator's deadline with its source", async () => {
    const res = await request(app()).post("/api/tax-certificates").send({ ...fl("O-2"), state: "OH", notes: "bought at the spring sale", redemptionDeadline: "2025-06-01", redemptionDeadlineSource: "Franklin County certificate 2024-55" });
    expect(res.status).toBe(201);
    expect(res.body.certificate).toMatchObject({
      state: "OH", redemptionDeadline: "2025-06-01", deadlineSource: "operator_entered", status: "active",
      notes: "bought at the spring sale\nRedemption deadline entered by the operator (RangeMeridian has no rule to compute it). Source: Franklin County certificate 2024-55",
    });
    expect(h.deadlineRuleFor).toHaveBeenCalledWith(41, expect.objectContaining({ state: "OH", deadline: "2025-06-01" }), "operator_entered", "Franklin County certificate 2024-55");
    expect(h.ops).toEqual(["insert:tax_certificates@db", "expiry@db", "emit:cert-1"]);
  });

  it("an operator deadline before the sale date is refused (400); without its source it is a 422; nothing is written", async () => {
    const before = await request(app()).post("/api/tax-certificates").send({ ...fl("O-3"), state: "OH", redemptionDeadline: "2024-01-01", redemptionDeadlineSource: "county notice" });
    expect(before.status).toBe(400);
    expect(before.body.message).toBe("The redemption deadline you entered is before the sale date.");
    const bare = await request(app()).post("/api/tax-certificates").send({ ...fl("O-4"), state: "OH", redemptionDeadline: "2025-06-01" });
    expect(bare.status).toBe(422);
    expect(bare.body.error).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(bare.body.details)).toContain("a redemption deadline you enter needs its source");
    expect(writesAttempted()).toEqual([]);
  });

  it("still records the owner mailing address it is given (only the import leaves it out)", async () => {
    const ownerAddress = { line1: "1 Main St", city: "Lakeland", state: "FL", zip: "33801" };
    const res = await request(app()).post("/api/tax-certificates").send({ ...fl("O-1"), ownerAddress });
    expect(res.status).toBe(201);
    expect(certsWritten()[0]).toMatchObject({ apn: "O-1", ownerAddress });
  });

  it("a natural-key collision answers the same 400", async () => {
    h.failInsert = { at: 1, message: 'duplicate key value violates unique constraint "tax_certificates_natural_key_uk"' };
    const res = await request(app()).post("/api/tax-certificates").send(fl("D-1"));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("A certificate already exists for this (state, county, APN, sale date)");
    expect(h.emitCertAcquired).not.toHaveBeenCalled();
  });
});

// ─── 2. preview ─────────────────────────────────────────────────────────────

describe("POST /api/tax-certificates/import/preview — judges every row, writes nothing", () => {
  it("returns each row's verdict and deadline, and touches nothing", async () => {
    const rows = [
      fl("P-1"),
      { ...fl("P-2"), state: "NC", saleType: "deed" },
      { ...fl("P-3"), state: "OH" },
      { ...fl("P-4"), state: "OH", redemptionDeadline: "2025-09-01", redemptionDeadlineSource: "county notice 77" },
      { ...fl("P-5"), purchaseAmountCents: undefined },
      { ...fl("P-6"), saleDate: "6/1/2024" },
    ];
    const res = await request(app()).post("/api/tax-certificates/import/preview").send({ rows });
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ total: 6, ok: 3, failed: 3 });
    expect(res.body.rows[0]).toEqual({ index: 0, ok: true, redemptionDeadline: "2026-06-01", deadlineSource: "computed_preliminary", status: "active" });
    expect(res.body.rows[1]).toMatchObject({ index: 1, ok: true, redemptionDeadline: "2024-06-01", status: "deed_obtained" });
    expect(res.body.rows[2]).toEqual({ index: 2, ok: false, errors: [expect.stringContaining("RangeMeridian has no encoded redemption rule for OH")] });
    expect(res.body.rows[3]).toMatchObject({ index: 3, ok: true, redemptionDeadline: "2025-09-01", deadlineSource: "operator_entered" });
    expect(res.body.rows[4]).toEqual({ index: 4, ok: false, errors: ["Purchase amount is missing."] });
    expect(res.body.rows[5].errors[0]).toMatch(/not a calendar date written YYYY-MM-DD/);
    expect(writesAttempted()).toEqual([]);
    expect(h.committed).toEqual([]);
    expect(h.emitCertAcquired).not.toHaveBeenCalled();
    expect(h.deadlineRuleFor).not.toHaveBeenCalled();
  });

  it("a file whose every row is good is still only judged: nothing is inserted, registered or announced", async () => {
    const res = await request(app()).post("/api/tax-certificates/import/preview").send({ rows: [fl("Q-1"), fl("Q-2")] });
    expect(res.status).toBe(200);
    expect(res.body.counts).toEqual({ total: 2, ok: 2, failed: 0 });
    expect(writesAttempted()).toEqual([]);
    expect(h.committed).toEqual([]);
    expect(h.emitCertAcquired).not.toHaveBeenCalled();
  });

  it("flags a duplicate within the file and one already on the org's clock — but not another org's certificate", async () => {
    h.existing.push({ organizationId: 41, state: "FL", county: "Polk", apn: "E-1", saleDate: "2024-06-01" });
    h.existing.push({ organizationId: 99, state: "FL", county: "Polk", apn: "E-2", saleDate: "2024-06-01" });
    const res = await request(app()).post("/api/tax-certificates/import/preview").send({ rows: [fl("W-1"), fl("E-1"), fl("W-1"), fl("E-2")] });
    expect(res.status).toBe(200);
    expect(res.body.rows.map((r: { ok: boolean }) => r.ok)).toEqual([true, false, false, true]);
    expect(res.body.rows[1].errors).toEqual(["A certificate for this state, county, APN and sale date is already on your redemption clock."]);
    expect(res.body.rows[2].errors).toEqual(["Same state, county, APN and sale date as row 1 of this file."]);
    expect(writesAttempted()).toEqual([]);
  });

  it("refuses a body without rows, an empty file, and more than 2,000 rows", async () => {
    expect((await request(app()).post("/api/tax-certificates/import/preview").send({})).status).toBe(400);
    expect((await request(app()).post("/api/tax-certificates/import/preview").send({ rows: [] })).status).toBe(400);
    const big = await request(app()).post("/api/tax-certificates/import/preview").send({ rows: Array.from({ length: 2_001 }, (_, i) => fl(`B-${i}`)) });
    expect(big.status).toBe(400);
    expect(big.body.message).toMatch(/at most 2,000 certificates; this file has 2,001/);
    const atCap = await request(app()).post("/api/tax-certificates/import/preview").send({ rows: Array.from({ length: 2_000 }, (_, i) => fl(`C-${i}`)) });
    expect(atCap.status).toBe(200);
    expect(writesAttempted()).toEqual([]);
  });
});

// ─── 3–4. import ────────────────────────────────────────────────────────────

describe("an import carries only the import's columns", () => {
  it("a row with an owner mailing address or a record link is refused by column name, and nothing is written", async () => {
    const rows = [
      fl("C-1"),
      { ...fl("C-2"), ownerAddress: { line1: "1 Main St" } },
      { ...fl("C-3"), listingId: 7, propertyId: 9 },
    ];
    const preview = await request(app()).post("/api/tax-certificates/import/preview").send({ rows });
    expect(preview.status).toBe(200);
    expect(preview.body.counts).toEqual({ total: 3, ok: 1, failed: 2 });
    expect(preview.body.rows[1].errors).toEqual([expect.stringContaining('"ownerAddress" is not a column a certificate import carries')]);
    expect(preview.body.rows[2].errors[0]).toMatch(/"listingId", "propertyId" are not columns/);
    const imp = await request(app()).post("/api/tax-certificates/import").send({ rows });
    expect(imp.status).toBe(400);
    expect(certsWritten()).toEqual([]);
  });

  it("a good import writes no owner mailing address", async () => {
    const res = await request(app()).post("/api/tax-certificates/import").send({ rows: [fl("C-4", { ownerName: "R. Owner" })] });
    expect(res.status).toBe(201);
    expect(certsWritten()[0]).toMatchObject({ apn: "C-4", ownerName: "R. Owner" });
    expect(certsWritten()[0].ownerAddress ?? null).toBeNull();
  });
});

describe("POST /api/tax-certificates/import — all or nothing", () => {
  it("one bad row refuses the whole file, names that row, and writes nothing", async () => {
    const res = await request(app()).post("/api/tax-certificates/import").send({ rows: [fl("G-1"), { ...fl("G-2"), state: "OH" }, fl("G-3")] });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Fix every row with an error before importing — nothing is imported partially.");
    expect(res.body.details.counts).toEqual({ total: 3, ok: 2, failed: 1 });
    expect(res.body.details.rows[1]).toEqual({ index: 1, ok: false, errors: [expect.stringContaining("RangeMeridian has no encoded redemption rule for OH")] });
    expect(writesAttempted()).toEqual([]);
    expect(h.emitCertAcquired).not.toHaveBeenCalled();
  });

  it("a duplicate within the file refuses and writes nothing", async () => {
    const res = await request(app()).post("/api/tax-certificates/import").send({ rows: [fl("H-1"), fl("H-2"), fl("H-1")] });
    expect(res.status).toBe(400);
    expect(res.body.details.rows[2].errors).toEqual(["Same state, county, APN and sale date as row 1 of this file."]);
    expect(writesAttempted()).toEqual([]);
  });

  it("a duplicate of one of the org's certificates refuses and writes nothing", async () => {
    h.existing.push({ organizationId: 41, state: "FL", county: "Polk", apn: "J-2", saleDate: "2024-06-01" });
    const res = await request(app()).post("/api/tax-certificates/import").send({ rows: [fl("J-1"), fl("J-2")] });
    expect(res.status).toBe(400);
    expect(res.body.details.rows[1].ok).toBe(false);
    expect(writesAttempted()).toEqual([]);
  });

  it("another org's certificate with the same key is not a duplicate (the query is org-scoped)", async () => {
    h.existing.push({ organizationId: 99, state: "FL", county: "Polk", apn: "K-1", saleDate: "2024-06-01" });
    const res = await request(app()).post("/api/tax-certificates/import").send({ rows: [fl("K-1")] });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ created: 1 });
  });

  it("a valid file inserts every row in ONE transaction, registers each expiry inside it, and announces only after commit", async () => {
    const rows = [fl("V-1"), { ...fl("V-2"), state: "NC", saleType: "deed" }, { ...fl("V-3"), state: "OH", redemptionDeadline: "2025-06-01", redemptionDeadlineSource: "county notice 9" }];
    const res = await request(app()).post("/api/tax-certificates/import").send({ rows });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ created: 3 });
    expect(h.ops).toEqual([
      "tx:begin",
      "insert:tax_certificates@tx", "expiry@tx",
      "insert:tax_certificates@tx",
      "insert:tax_certificates@tx", "expiry@tx",
      "tx:commit",
      "emit:cert-1", "emit:cert-2", "emit:cert-3",
    ]);
    expect(certsWritten().map((r) => [r.apn, r.organizationId, r.redemptionDeadline, r.status, r.deadlineSource])).toEqual([
      ["V-1", 41, "2026-06-01", "active", "computed_preliminary"],
      ["V-2", 41, "2024-06-01", "deed_obtained", "computed_preliminary"],
      ["V-3", 41, "2025-06-01", "active", "operator_entered"],
    ]);
    // The deadline citation is the same rule the single create cites.
    expect(h.registerRedemptionExpiry.mock.calls[1][1]).toMatchObject({ certificateId: "cert-3", date: "2025-06-01", ruleCited: { kind: "county_record", source: "county notice 9" }, recordedBy: "u-41" });
  });

  it("a failure inside the transaction (a key taken mid-import) writes and announces nothing", async () => {
    h.failInsert = { at: 2, message: 'duplicate key value violates unique constraint "tax_certificates_natural_key_uk"' };
    const res = await request(app()).post("/api/tax-certificates/import").send({ rows: [fl("R-1"), fl("R-2"), fl("R-3")] });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Nothing was imported/);
    expect(h.ops).toContain("tx:rollback");
    expect(h.committed).toEqual([]);
    expect(h.emitCertAcquired).not.toHaveBeenCalled();
  });
});

// ─── 5. population: one rule, not two ───────────────────────────────────────

function callsIn(node: ts.Node): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression)) out.add(n.expression.text);
      else if (ts.isPropertyAccessExpression(n.expression)) {
        out.add(`.${n.expression.name.text}`);
        // `.insert(taxCertificates)` — the write of a certificate row.
        if (n.expression.name.text === "insert" && n.arguments[0] && ts.isIdentifier(n.arguments[0])) out.add(`.insert(${n.arguments[0].text})`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

const read = (relPath: string) => fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

describe("population — every create path reaches the one rule", () => {
  it("the single create and both import routes call the shared service; the route file holds no copy of the rule", () => {
    const file = "server/routes-tax-certificates.ts";
    const sf = parseSource(file, read(file));
    const routes = new Map<string, Set<string>>();
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "post" && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) {
        routes.set(n.arguments[0].text, callsIn(n));
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    const create = routes.get("/api/tax-certificates");
    const preview = routes.get("/api/tax-certificates/import/preview");
    const imp = routes.get("/api/tax-certificates/import");
    // Vacuity: all three registrations were found and read.
    expect([create, preview, imp].every(Boolean)).toBe(true);
    expect(create).toContain("prepareTaxCertificate");
    expect(create).toContain("writePreparedTaxCertificate");
    expect(create).toContain("announceCertAcquired");
    expect(preview).toContain("validateTaxCertificateImport");
    expect(imp).toContain("importTaxCertificates");
    const whole = callsIn(sf);
    expect(whole.has("computeRedemptionDeadline")).toBe(false);
    expect(whole.has(".insert(taxCertificates)")).toBe(false);
    expect(whole.has("registerRedemptionExpiry")).toBe(false);
    expect(whole.has("emitCertAcquired")).toBe(false);
  });

  it("the import's validation and write go through the same prepare and write steps as the single create", () => {
    const file = "server/services/tax/createTaxCertificate.ts";
    const sf = parseSource(file, read(file));
    const fns = new Map<string, Set<string>>();
    sf.forEachChild((n) => { if (ts.isFunctionDeclaration(n) && n.name) fns.set(n.name.text, callsIn(n)); });
    // Both entry points (single create, import row) reach the ONE deadline
    // decision; only their field sets differ.
    expect(fns.get("validateTaxCertificateImport")).toContain("prepareImportedTaxCertificateRow");
    expect(fns.get("prepareImportedTaxCertificateRow")).toContain("decideTaxCertificate");
    expect(fns.get("prepareTaxCertificate")).toContain("decideTaxCertificate");
    expect(fns.get("importTaxCertificates")).toContain("validateTaxCertificateImport");
    expect(fns.get("importTaxCertificates")).toContain("writePreparedTaxCertificate");
    expect(fns.get("importTaxCertificates")).toContain("announceCertAcquired");
    expect(fns.get("decideTaxCertificate")).toContain("computeRedemptionDeadline");
  });

  it("no other server file inserts a certificate or computes a deadline, except the named paths", () => {
    // Each exception is a named, separate path — not a copy of the create rule.
    const INSERTS = new Set([
      "server/services/tax/createTaxCertificate.ts", // the rule
      "server/routes-tax-researcher.ts", // won-bid handoff: its own builder from the auction lot
      "server/storage/sampleSeedRepo.ts", // onboarding sample data
    ]);
    const COMPUTES = new Set([
      "server/services/tax/createTaxCertificate.ts", // the rule
      "server/jobs/redemptionClockRefresh.ts", // nightly recompute of computed deadlines
      "server/services/tax/correctCertificate.ts", // a corrected sale date: the computed deadline again
      "server/services/onboarding/sampleTaxFixtures.ts", // sample data
    ]);
    const files = listServerSources();
    expect(files.length).toBeGreaterThan(500);
    const inserting: string[] = [];
    const computing: string[] = [];
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      if (!/taxCertificates|computeRedemptionDeadline/.test(text)) continue;
      const calls = callsIn(parseSource(f, text));
      if (calls.has(".insert(taxCertificates)")) inserting.push(rel(f));
      if (calls.has("computeRedemptionDeadline")) computing.push(rel(f));
    }
    expect(inserting.sort()).toEqual([...INSERTS].sort());
    expect(computing.sort()).toEqual([...COMPUTES].sort());
  });
});

// The fake's org filter must itself read the org from the rendered WHERE, or
// the org-scope test above would pass vacuously.
describe("harness canary", () => {
  it("the rendered duplicate query carries organization_id as a bound parameter", async () => {
    const { and, eq, inArray } = await import("drizzle-orm");
    const { taxCertificates } = await import("@shared/schema");
    const q = new PgDialect().sqlToQuery(and(eq(taxCertificates.organizationId, 41), inArray(taxCertificates.apn, ["X"]))!);
    expect(q.sql).toMatch(/"organization_id" = \$1/);
    expect(q.params[0]).toBe(41);
  });
});
