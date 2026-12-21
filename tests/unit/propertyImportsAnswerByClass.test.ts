/**
 * Census slice — the property CSV imports answer a refusal by its class, and a
 * fault as a 500 whose text stays in the log (DEFECT-0050, the 4xx half held by
 * caughtErrorTextIsNotTheMessage).
 *
 * Measured on main before the change:
 *   - POST /api/properties/import and /api/properties/import/preview answered
 *     EVERY throw as 400 with `err.message`. A database fault inside
 *     importProperties is not the caller's to fix, and its driver text went to
 *     the caller as a 400. The lead imports were fixed this way in census
 *     slice 10 (leadImportsAnswerByClass); the property twins were not.
 *   - POST /api/import/notes and /api/import/:entityType answered a CSV refusal
 *     with the thrower's own wording (`error.message`) rather than the fixed
 *     copy and closed code every other import route answers with.
 *
 * Driven through the real routes and the real parser. 500 assertions run under
 * NODE_ENV=production, where Errors.internal answers its generic copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { CSV_INPUT_REFUSAL_COPY } from "../../server/services/csvInputRefusal";

const SENTINEL = "SENTINEL-4c1e";
const LEAK = new RegExp(`${SENTINEL}|Failed query|insert into|\\$\\d`, "i");

const h = vi.hoisted(() => ({
  csv: "",
  importFault: null as unknown,
  parseFault: null as unknown,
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
  requirePermission: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/middleware/fileUploadSecurity", () => {
  // Every upload middleware hands the handler the CSV the test set.
  const attach = (req: { file?: unknown }, _s: unknown, n: () => void) => {
    req.file = { buffer: Buffer.from(h.csv), originalname: "upload.csv", mimetype: "text/csv", size: h.csv.length };
    n();
  };
  return {
    createUploadMiddleware: () => ({ single: () => attach, array: () => attach }),
    validateFileMiddleware: () => (_q: unknown, _s: unknown, n: () => void) => n(),
  };
});
vi.mock("../../server/services/usageLimits", async (orig) => ({
  ...(await orig<typeof import("../../server/services/usageLimits")>()),
  checkUsageLimit: async () => ({ allowed: true, current: 0, limit: null, resourceType: "properties", tier: "pro" }),
}));
vi.mock("../../server/storage", () => ({
  storage: { createAuditLogEntry: async () => ({ id: 1 }) },
  db: {},
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/importExport", async (orig) => {
  const real = await orig<typeof import("../../server/services/importExport")>();
  return {
    ...real,
    // The REAL parser unless a test injects a non-refusal fault.
    parseCSV: (s: string) => {
      if (h.parseFault) throw h.parseFault;
      return real.parseCSV(s);
    },
    importProperties: async (rows: Array<Record<string, string>>) => {
      if (h.importFault) throw h.importFault;
      return { totalRows: rows.length, successCount: rows.length, errorCount: 0, errors: [] };
    },
  };
});

/** A driver error shaped like drizzle's: SQL in the message. */
const driverError = () =>
  new Error(`Failed query: insert into "properties" ("organization_id", "apn") values ($1, $2) ${SENTINEL}`);

/** Rows whose cells are all blank: the real parser finds no header at all. */
const NO_HEADER = ",,\n , \n";
const GOOD = "apn,county,state\n123-45,Brewster,TX\n";

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.csv = GOOD;
  h.importFault = h.parseFault = null;
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function propertyApp() {
  const a = express();
  a.use(express.json());
  const { registerPropertyRoutes } = await import("../../server/routes-properties");
  registerPropertyRoutes(a);
  return a;
}
async function importExportApp() {
  const a = express();
  a.use(express.json());
  const { registerImportExportRoutes } = await import("../../server/routes-import-export");
  registerImportExportRoutes(a);
  return a;
}

describe.each([["/api/properties/import"], ["/api/properties/import/preview"]])("POST %s", (path) => {
  it("a CSV with no header row: 400, fixed copy, { reason: 'no_header' }", async () => {
    h.csv = NO_HEADER;
    const res = await request(await propertyApp()).post(path);
    expect(res.status).toBe(400);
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
    const res = await request(await propertyApp()).post(path);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a good file is answered 200", async () => {
    const res = await request(await propertyApp()).post(path);
    expect(res.status).toBe(200);
  });
});

describe("POST /api/properties/import — a database fault inside the import", () => {
  it("is a 500 with no driver text, never a 400 echoing it", async () => {
    process.env.NODE_ENV = "production";
    h.importFault = driverError();
    const res = await request(await propertyApp()).post("/api/properties/import");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe.each([["/api/import/notes"], ["/api/import/properties"]])("POST %s", (path) => {
  it("a CSV with no header row: 400, fixed copy, { reason: 'no_header' } — not the thrower's text", async () => {
    h.csv = NO_HEADER;
    const res = await request(await importExportApp()).post(path);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      message: CSV_INPUT_REFUSAL_COPY.no_header,
      details: { reason: "no_header" },
    });
    expect(res.body.message).not.toBe("CSV is empty: it needs a header row");
  });
});
