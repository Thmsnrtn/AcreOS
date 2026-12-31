/**
 * Mobile-home utility split / billback — the REAL route handlers in
 * server/routes-rent-ledger.ts, driven with the database mocked BY TABLE, with
 * every query's WHERE clause captured and rendered to SQL so tenancy is asserted
 * on the query itself, not on what the mock returned.
 *
 * Proves:
 *   1. every read and write the generate and list handlers make is org-scoped
 *      (properties, pads, leases, meter reads, utility bills) — and another org's
 *      property is a 404 that reads nothing further and writes nothing;
 *   2. the generate route splits by each method through the real handler: pads in
 *      name order with numbers as numbers (Pad 2 before Pad 10), vacant pads (no
 *      active lease) neither billed nor refused, the remainder on a named pad,
 *      shares + absorbed = the bill;
 *   3. it is compute-and-freeze ONLY: the sole table written is utility_bills, no
 *      rent charge is created, and the response says posted: false;
 *   4. a refusal is a 400 in the server's words and writes nothing;
 *   5. the routes are mounted (a vacuity floor: this suite read the real registrar).
 *
 * No DATABASE_URL required — the db module is mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const h = vi.hoisted(() => ({
  rowsByTable: new Map<unknown, unknown[]>(),
  selects: [] as Array<{ table: unknown; where: unknown }>,
  inserts: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
}));

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const select = () => {
    let table: unknown;
    let where: unknown;
    const link: any = {
      from: (t: unknown) => {
        table = t;
        return link;
      },
      innerJoin: () => link,
      where: (w: unknown) => {
        where = w;
        return link;
      },
      orderBy: () => link,
      limit: () => link,
      then: (resolve: any, reject: any) => {
        h.selects.push({ table, where });
        return Promise.resolve(h.rowsByTable.get(table) ?? []).then(resolve, reject);
      },
    };
    return link;
  };
  const insert = (table: unknown) => {
    const link: any = {
      values: (values: Record<string, unknown>) => {
        h.inserts.push({ table, values });
        return link;
      },
      onConflictDoUpdate: () => link,
      onConflictDoNothing: () => link,
      returning: () => Promise.resolve([{ id: "bill", ...h.inserts[h.inserts.length - 1]?.values }]),
    };
    return link;
  };
  return { ...actual, db: { select, insert } };
});

import { registerRentLedgerRoutes } from "../../server/routes-rent-ledger";
import { meterReads, properties, rentalLeases, rentalUnits, utilityBills } from "@shared/schema";

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

function registeredRoutes(): Map<string, Handler> {
  const routes = new Map<string, Handler>();
  const app: Record<string, unknown> = {};
  for (const verb of ["get", "post", "patch", "put", "delete"]) {
    app[verb] = (path: string, ...args: unknown[]) =>
      routes.set(`${verb.toUpperCase()} ${path}`, args[args.length - 1] as Handler);
  }
  registerRentLedgerRoutes(app as never);
  return routes;
}

function fakeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

const ORG = 7;
const req = (params: Record<string, string>, body: Record<string, unknown> = {}, query: Record<string, string> = {}) => ({
  params,
  body,
  query,
  organization: { id: ORG },
  user: { id: "user-1" },
});

const routes = registeredRoutes();
const generate = routes.get("POST /api/properties/:propertyId/utility-billback/generate")!;
const listBills = routes.get("GET /api/properties/:propertyId/utility-bills")!;

// Declared out of name order on purpose: the route must put "Pad 2" before "Pad 10".
const PADS = [
  { id: "p10", label: "Pad 10", squareFeet: 900 },
  { id: "p2", label: "Pad 2", squareFeet: 900 },
  { id: "p1", label: "Pad 1", squareFeet: 900 },
];
const PERIOD = { utilityKind: "water", periodStart: "2026-01-01", periodEnd: "2026-01-31" };

beforeEach(() => {
  h.rowsByTable.clear();
  h.selects.length = 0;
  h.inserts.length = 0;
  h.rowsByTable.set(properties, [{ id: 11 }]);
  h.rowsByTable.set(rentalUnits, PADS);
  // Pads 1 and 10 are leased; Pad 2 is vacant.
  h.rowsByTable.set(rentalLeases, [{ unitId: "p1" }, { unitId: "p10" }]);
});

const run = async (body: Record<string, unknown>) => {
  const res = fakeRes();
  await generate(req({ propertyId: "11" }, { ...PERIOD, ...body }), res);
  return res;
};
const sqlOf = (cond: unknown) => new PgDialect().sqlToQuery(cond as SQL);

describe("routes are mounted", () => {
  it("the real registrar carries the generate and list routes", () => {
    expect(generate).toBeTypeOf("function");
    expect(listBills).toBeTypeOf("function");
  });
});

describe("tenancy — every query is org-scoped in the SQL itself", () => {
  it("generate: the property, pad, lease reads all bind organization_id = the caller's org", async () => {
    const res = await run({ method: "rubs", basis: "equal", masterBillCents: 10_000 });
    expect(res.statusCode).toBe(200);
    const tables = h.selects.map((s) => s.table);
    expect(tables).toEqual(expect.arrayContaining([properties, rentalUnits, rentalLeases]));
    for (const s of h.selects) {
      const q = sqlOf(s.where);
      expect(q.sql, "a read with no organization_id filter").toMatch(/"organization_id" = \$\d/);
      expect(q.params).toContain(ORG);
    }
  });

  it("the pad and lease reads are also bound to THIS property, and retired pads are excluded in the SQL", async () => {
    await run({ method: "rubs", basis: "equal", masterBillCents: 10_000 });
    for (const table of [rentalUnits, rentalLeases]) {
      const read = h.selects.find((s) => s.table === table)!;
      expect(sqlOf(read.where).params, "a pad/lease read not bound to the property").toContain(11);
    }
    const padRead = sqlOf(h.selects.find((s) => s.table === rentalUnits)!.where);
    expect(padRead.sql).toMatch(/"status" <> \$\d/);
    expect(padRead.params).toContain("retired");
    expect(padRead.params).toContain("pad");
  });

  it("submeter: the meter-read lookups are org-scoped too", async () => {
    h.rowsByTable.set(meterReads, [{ reading: "10", readOn: "2026-01-02" }]);
    const res = await run({ method: "submeter", ratePerUnitCents: 100 });
    expect(res.statusCode).toBe(200);
    const reads = h.selects.filter((s) => s.table === meterReads);
    expect(reads.length).toBeGreaterThan(0);
    for (const s of reads) expect(sqlOf(s.where).sql).toMatch(/"organization_id" = \$\d/);
  });

  it("submeter: takes a rate below a cent, end to end, and refuses one too fine to bill", async () => {
    h.rowsByTable.set(meterReads, [{ reading: "100", readOn: "2026-01-02" }, { reading: "1100.5", readOn: "2026-01-30" }]);
    const res = await run({ method: "submeter", ratePerUnitCents: 12.5 });
    expect(res.statusCode).toBe(200);
    const pad1 = (res.body.proposedLines as Array<Record<string, any>>).find((l) => l.label === "Pad 1")!;
    expect(pad1).toMatchObject({ basisAmount: 1000.5, allocatedCents: 12_506 }); // 12,506.25¢
    expect(h.inserts.every((i) => i.values.allocatedCents === 12_506)).toBe(true);
    expect(res.body.statementMarkdown).toContain("Rate: $0.125 per meter unit");
    for (const ratePerUnitCents of [0.00001, -1, 1_000_001]) {
      expect((await run({ method: "submeter", ratePerUnitCents })).statusCode, String(ratePerUnitCents)).toBe(422);
    }
  });

  it("submeter: every meter-read lookup is bounded on BOTH sides by the period (read-period rule, 2026-12-20)", async () => {
    // Founder ruling #1043 7888612269 item 1. The lookup used to bind only
    // read_on <= periodEnd, so a read from an earlier month opened the period.
    h.rowsByTable.set(meterReads, []);
    const res = await run({ method: "submeter", ratePerUnitCents: 100 });
    expect(res.statusCode).toBe(200);
    const reads = h.selects.filter((s) => s.table === meterReads);
    expect(reads.length).toBe(PADS.length); // one lookup per pad, vacant ones included
    for (const s of reads) {
      const q = sqlOf(s.where);
      expect(q.sql).toMatch(/"read_on" >= \$\d/);
      expect(q.sql).toMatch(/"read_on" <= \$\d/);
      expect(q.params).toContain(PERIOD.periodStart);
      expect(q.params).toContain(PERIOD.periodEnd);
    }
  });

  it("submeter: a read the query should not have returned is still not used (the helper applies the window itself)", async () => {
    // The mock ignores the WHERE, so these rows reach the handler as if the
    // query were unbounded: one December read and one January read per pad.
    h.rowsByTable.set(meterReads, [
      { reading: "100", readOn: "2025-12-15" },
      { reading: "140", readOn: "2026-01-20" },
    ]);
    const res = await run({ method: "submeter", ratePerUnitCents: 100 });
    expect(res.statusCode).toBe(200);
    const lines = res.body.proposedLines as Array<Record<string, any>>;
    const pad1 = lines.find((l) => l.label === "Pad 1")!;
    expect(pad1.allocatedCents).toBeNull();
    expect(pad1.refusedReason).toMatch(/^Needs two meter reads dated inside the billing period \(2026-01-01 to 2026-01-31\); found 1\./);
    expect(h.inserts).toHaveLength(0);
  });

  it("another org's property is a 404: nothing further is read and nothing is written", async () => {
    h.rowsByTable.set(properties, []);
    const res = await run({ method: "rubs", basis: "equal", masterBillCents: 10_000 });
    expect(res.statusCode).toBe(404);
    expect(h.selects.map((s) => s.table)).toEqual([properties]);
    expect(h.inserts).toHaveLength(0);
  });

  it("the frozen rows carry the caller's org, and the list read binds it", async () => {
    await run({ method: "rubs", basis: "equal", masterBillCents: 10_000 });
    expect(h.inserts.length).toBeGreaterThan(0);
    for (const i of h.inserts) expect(i.values.organizationId).toBe(ORG);

    h.selects.length = 0;
    const res = fakeRes();
    await listBills(req({ propertyId: "11" }), res);
    expect(h.selects).toHaveLength(1);
    expect(h.selects[0].table).toBe(utilityBills);
    const q = sqlOf(h.selects[0].where);
    expect(q.sql).toMatch(/"organization_id" = \$\d/);
    expect(q.params).toEqual(expect.arrayContaining([ORG, 11]));
  });
});

describe("the split, through the real handler", () => {
  it("equal share per OCCUPIED pad: pads in name order, the vacant pad named and not billed, remainder named", async () => {
    // $100.01 over the two leased pads (Pad 1, Pad 10) → 5000 + 5001; Pad 2 is vacant.
    const res = await run({ method: "rubs", basis: "equal", masterBillCents: 10_001 });
    expect(res.statusCode).toBe(200);
    const lines = res.body.proposedLines as Array<Record<string, any>>;
    expect(lines.map((l) => l.label)).toEqual(["Pad 1", "Pad 10", "Pad 2"]); // billed pads in name order, then vacant
    expect(lines.find((l) => l.label === "Pad 2")).toMatchObject({ vacant: true, allocatedCents: null, refusedReason: null });
    expect(lines.filter((l) => !l.vacant).map((l) => l.allocatedCents)).toEqual([5_000, 5_001]);
    expect(res.body.billback.remainderUnitId).toBe("p10");
    expect(res.body.statementMarkdown).toMatch(/Vacant pads: Pad 2/);
    expect(res.body.statementMarkdown).toMatch(/\$0\.01 of rounding remainder is placed on Pad 10/);
    expect(res.body.padStatements.find((s: any) => s.label === "Pad 10").text).toMatch(/Includes \$0\.01/);
  });

  it("fixed share: the vacant pad's share is absorbed by the operator and stated", async () => {
    const res = await run({
      method: "fixed_share",
      masterBillCents: 100_000,
      fixedShareBpsByUnitId: { p1: 5_000, p2: 2_000, p10: 3_000 },
    });
    expect(res.statusCode).toBe(200);
    const lines = res.body.proposedLines as Array<Record<string, any>>;
    expect(lines.find((l) => l.label === "Pad 1")!.allocatedCents).toBe(50_000);
    expect(lines.find((l) => l.label === "Pad 10")!.allocatedCents).toBe(30_000);
    expect(res.body.billback.operatorAbsorbedCents).toBe(20_000);
    expect(res.body.statementMarkdown).toMatch(/Absorbed by the operator: \$200\.00/);
  });

  it("submeter: an occupied pad with no reads is refused by name; the vacant pad is not", async () => {
    h.rowsByTable.set(meterReads, []); // no reads anywhere
    const res = await run({ method: "submeter", ratePerUnitCents: 100 });
    expect(res.statusCode).toBe(200);
    const lines = res.body.proposedLines as Array<Record<string, any>>;
    expect(lines.find((l) => l.label === "Pad 1")!.refusedReason).toBeTruthy();
    expect(lines.find((l) => l.label === "Pad 2")).toMatchObject({ vacant: true, refusedReason: null });
    expect(res.body.billback.coverageComplete).toBe(false);
  });
});

describe("compute-and-freeze only — no charge, no money", () => {
  it("writes only utility_bills rows, one per billed pad, and reports posted: false", async () => {
    const res = await run({ method: "rubs", basis: "equal", masterBillCents: 10_000 });
    expect(res.body.posted).toBe(false);
    expect(res.body.frozenCount).toBe(2); // the vacant pad has no bill to freeze
    expect(new Set(h.inserts.map((i) => i.table))).toEqual(new Set([utilityBills]));
    expect(h.inserts.map((i) => i.values.unitId).sort()).toEqual(["p1", "p10"]);
    expect(res.body.statementMarkdown).toMatch(/RangeMeridian has not charged anyone and moved no money/);
  });
});

describe("refusals are 400s in the server's words and write nothing", () => {
  it("fixed share with a pad missing its share", async () => {
    const res = await run({ method: "fixed_share", masterBillCents: 100_000, fixedShareBpsByUnitId: { p1: 5_000, p10: 5_000 } });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/No fixed share is recorded for: Pad 2/);
    expect(h.inserts).toHaveLength(0);
  });

  it("fixed share totalling other than 100%", async () => {
    const res = await run({ method: "fixed_share", masterBillCents: 100_000, fixedShareBpsByUnitId: { p1: 5_000, p2: 1_000, p10: 1_000 } });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/70\.00%, not 100%/);
    expect(h.inserts).toHaveLength(0);
  });

  it("a method that needs a master bill, with none", async () => {
    const res = await run({ method: "fixed_share", fixedShareBpsByUnitId: {} });
    expect(res.statusCode).toBe(422);
    expect(h.inserts).toHaveLength(0);
  });
});
