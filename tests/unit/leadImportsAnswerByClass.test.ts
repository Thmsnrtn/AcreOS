/**
 * Census slice 10 — the lead import routes answer a refusal by its class, and
 * a fault as a 500 whose text stays in the log.
 *
 * Measured on main 563759dc5 before the change:
 *   - POST /api/leads/import and /api/leads/import/preview answered EVERY
 *     throw as 400 with `err.message`. A file that is not a CSV is the
 *     caller's to fix; a database fault inside importLeads is not, and its
 *     driver text ("Failed query: insert into …") went to the caller as a 400.
 *   - POST /api/leads/import/tax-delinquent did the same in its outer catch,
 *     and its per-row results echoed the raw driver error for every row whose
 *     insert failed. That is the SQL text the import pipeline's own
 *     importRowError (G11 §P6) exists to keep out of responses; this route
 *     never adopted it.
 *
 * Driven through the real routes, the real parser and the real
 * importRowError. 500 assertions run under NODE_ENV=production, where
 * Errors.internal answers its generic copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-7f3a";
const LEAK = new RegExp(`${SENTINEL}|Failed query|insert into|\\$\\d`, "i");

const h = vi.hoisted(() => ({
  importFault: null as unknown,
  parseFault: null as unknown,
  selectFault: null as unknown,
  batchFault: null as unknown,
  singleFault: null as unknown,
  created: [] as unknown[],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7, subscriptionTier: "pro" };
    n();
  },
}));
vi.mock("../../server/utils/permissions", async (orig) => ({
  ...(await orig<typeof import("../../server/utils/permissions")>()),
  attachPermissionContext: () => (_q: unknown, _s: unknown, n: () => void) => n(),
  requirePermission: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/middleware/roleScope", async (orig) => ({
  ...(await orig<typeof import("../../server/middleware/roleScope")>()),
  requireScope: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/middleware/usageLimitGate", async (orig) => ({
  ...(await orig<typeof import("../../server/middleware/usageLimitGate")>()),
  usageLimitGate: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/services/usageLimits", async (orig) => ({
  ...(await orig<typeof import("../../server/services/usageLimits")>()),
  checkUsageLimit: async () => ({ allowed: true, current: 0, limit: null, resourceType: "leads", tier: "pro" }),
}));
vi.mock("../../server/services/leadEvents", async (orig) => ({
  ...(await orig<typeof import("../../server/services/leadEvents")>()),
  emitLeadCreated: () => undefined,
}));
vi.mock("../../server/services/leads/importSuppressionHook", () => ({
  loadOutreachSuppression: async () => () => ({ suppressed: false }),
}));
vi.mock("../../server/storage", () => {
  // db.select(...).from(...).where(...) resolves to [] or rejects with the fault.
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where"]) chain[m] = () => chain;
  chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
    (h.selectFault ? Promise.reject(h.selectFault) : Promise.resolve([])).then(ok, bad);
  return {
    db: chain,
    storage: {
      createLeadsBatch: async (rows: unknown[]) => {
        if (h.batchFault) throw h.batchFault;
        h.created.push(...rows);
        return rows.map((r, i) => ({ id: i + 1, ...(r as object) }));
      },
      createLead: async (row: unknown) => {
        if (h.singleFault) throw h.singleFault;
        h.created.push(row);
        return { id: 99, ...(row as object) };
      },
    },
  };
});
vi.mock("../../server/services/importExport", async (orig) => {
  const real = await orig<typeof import("../../server/services/importExport")>();
  return {
    ...real,
    // The REAL parser unless a test injects a non-refusal fault.
    parseCSV: (s: string) => {
      if (h.parseFault) throw h.parseFault;
      return real.parseCSV(s);
    },
    importLeads: async (rows: Array<Record<string, string>>) => {
      if (h.importFault) throw h.importFault;
      return { totalRows: rows.length, successCount: rows.length, errorCount: 0, duplicatesSkipped: 0, errors: [] };
    },
  };
});

/** A driver error shaped like drizzle's: SQL in the message, the pg error as cause. */
function driverError(code: string, column: string): Error {
  const e = new Error(`Failed query: insert into "leads" ("organization_id", "apn") values ($1, $2) ${SENTINEL}`);
  (e as Error & { cause?: unknown }).cause = { code, column };
  return e;
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.importFault = h.parseFault = h.selectFault = h.batchFault = h.singleFault = null;
  h.created.length = 0;
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json({ limit: "5mb" }));
  const { registerLeadRoutes } = await import("../../server/routes-leads");
  registerLeadRoutes(a);
  return a;
}

/** Rows whose cells are all blank: the real parser finds no header at all. */
const NO_HEADER = ",,\n , \n";
const GOOD = "firstName,lastName\nAnn,Lee\n";

describe("the CSV refusal is typed, with a closed code and fixed copy", () => {
  it("the real parser throws CsvInputError with the code for each refusal", async () => {
    const { parseCSV } = await vi.importActual<typeof import("../../server/services/importExport")>(
      "../../server/services/importExport",
    );
    const { CsvInputError } = await import("../../server/services/csvInputRefusal");
    const caught = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return e;
      }
      return null;
    };
    const notText = caught(() => parseCSV(42 as unknown as string));
    const noHeader = caught(() => parseCSV(NO_HEADER));
    expect(notText).toBeInstanceOf(CsvInputError);
    expect((notText as InstanceType<typeof CsvInputError>).code).toBe("not_text");
    expect(noHeader).toBeInstanceOf(CsvInputError);
    expect((noHeader as InstanceType<typeof CsvInputError>).code).toBe("no_header");
  });

  it("importExport re-exports the same class the routes answer by", async () => {
    const a = await vi.importActual<typeof import("../../server/services/importExport")>("../../server/services/importExport");
    const b = await import("../../server/services/csvInputRefusal");
    expect(a.CsvInputError).toBe(b.CsvInputError);
  });

  it("the copy table is closed and frozen: one line per code", async () => {
    const { CSV_INPUT_REFUSAL_COPY } = await import("../../server/services/csvInputRefusal");
    expect(Object.isFrozen(CSV_INPUT_REFUSAL_COPY)).toBe(true);
    expect(Object.keys(CSV_INPUT_REFUSAL_COPY).sort()).toEqual(["no_header", "not_text"]);
  });
});

describe.each([["/api/leads/import"], ["/api/leads/import/preview"]])("POST %s", (path) => {
  it("a CSV with no header row: 400, fixed copy, { reason: 'no_header' }", async () => {
    const res = await request(await app())
      .post(path)
      .attach("file", Buffer.from(NO_HEADER), { filename: "blank.csv", contentType: "text/csv" });
    expect(res.status).toBe(400);
    const { CSV_INPUT_REFUSAL_COPY } = await import("../../server/services/csvInputRefusal");
    expect(res.body).toMatchObject({
      error: "BAD_REQUEST",
      message: CSV_INPUT_REFUSAL_COPY.no_header,
      details: { reason: "no_header" },
    });
    // The thrower's own wording is for the log, not the response.
    expect(res.body.message).not.toBe("CSV is empty: it needs a header row");
  });

  it("a fault that is not a refusal is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.parseFault = new Error(`parser blew up ${SENTINEL}`);
    const res = await request(await app())
      .post(path)
      .attach("file", Buffer.from(GOOD), { filename: "ok.csv", contentType: "text/csv" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("POST /api/leads/import — a database fault inside importLeads", () => {
  it("is a 500, not a 400 carrying the driver's SQL", async () => {
    process.env.NODE_ENV = "production";
    h.importFault = driverError("57P01", "apn");
    const res = await request(await app())
      .post("/api/leads/import")
      .attach("file", Buffer.from(GOOD), { filename: "ok.csv", contentType: "text/csv" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a good file still imports (200)", async () => {
    const res = await request(await app())
      .post("/api/leads/import")
      .attach("file", Buffer.from(GOOD), { filename: "ok.csv", contentType: "text/csv" });
    expect(res.status).toBe(200);
    expect(res.body.successCount).toBe(1);
  });
});

describe("POST /api/leads/import/tax-delinquent", () => {
  const body = {
    mappedData: [
      { owner_name: "Ann Lee", parcel_id: "001-002", state: "TX", county: "Travis", property_address: "1 Oak" },
      { owner_name: "Bob Ray", parcel_id: "001-003", state: "TX", county: "Travis", property_address: "2 Elm" },
    ],
    columnMapping: {},
  };

  it("a database fault in the handler is a 500, not a 400 carrying the driver's SQL", async () => {
    process.env.NODE_ENV = "production";
    h.selectFault = driverError("57P01", "apn");
    const res = await request(await app()).post("/api/leads/import/tax-delinquent").send(body);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    expect(h.created).toHaveLength(0);
  });

  it("a row whose insert fails reports the field and the fix, never the SQL", async () => {
    h.batchFault = new Error("batch failed");
    h.singleFault = driverError("23502", "apn");
    const res = await request(await app()).post("/api/leads/import/tax-delinquent").send(body);
    expect(res.status).toBe(200);
    expect(res.body.errorCount).toBe(2);
    expect(res.body.errors).toHaveLength(2);
    for (const e of res.body.errors as Array<{ row: number; error: string }>) {
      expect(e.error).toMatch(/^apn: is required/);
      expect(e.error).not.toMatch(LEAK);
    }
  });

  it("a row error with SQL text and no driver code is still scrubbed", async () => {
    h.batchFault = new Error("batch failed");
    h.singleFault = new Error(`Failed query: insert into "leads" ("apn") values ($1) ${SENTINEL}`);
    const res = await request(await app()).post("/api/leads/import/tax-delinquent").send(body);
    expect(res.status).toBe(200);
    expect(res.body.errorCount).toBe(2);
    expect(JSON.stringify(res.body.errors)).not.toMatch(LEAK);
  });

  it("the happy path imports every row (200)", async () => {
    const res = await request(await app()).post("/api/leads/import/tax-delinquent").send(body);
    expect(res.status).toBe(200);
    expect(res.body.successCount).toBe(2);
    expect(res.body.errorCount).toBe(0);
  });
});
