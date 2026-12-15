/**
 * Census slice 37 — the property import routes answer a refusal by its class,
 * and a fault as a 500 whose text stays in the log.
 *
 * Measured on main 77afb4f9f before the change: POST /api/properties/import
 * and /api/properties/import/preview answered EVERY throw as a 400 carrying
 * `err.message`. A file that is not a CSV is the caller's to fix. A database
 * fault inside importProperties, or a usage-limit read that fails, is not —
 * and its driver text went to the caller as a 400. The lead import routes
 * were fixed the same way in census slice 10 (leadImportsAnswerByClass); this
 * adopts the same CsvInputError copy table rather than a second wording.
 *
 * Driven through the real registerPropertyRoutes and the real parser. 500
 * assertions run under NODE_ENV=production, where Errors.internal answers its
 * generic copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-p37c";
const LEAK = new RegExp(`${SENTINEL}|Failed query|insert into|\\$\\d`, "i");

const h = vi.hoisted(() => ({
  importFault: null as unknown,
  parseFault: null as unknown,
  usageFault: null as unknown,
  imported: 0,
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
vi.mock("../../server/services/usageLimits", async (orig) => ({
  ...(await orig<typeof import("../../server/services/usageLimits")>()),
  checkUsageLimit: async () => {
    if (h.usageFault) throw h.usageFault;
    return { allowed: true, current: 0, limit: null, resourceType: "properties", tier: "pro" };
  },
}));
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
      h.imported += rows.length;
      return { totalRows: rows.length, successCount: rows.length, errorCount: 0, errors: [] };
    },
  };
});

/** A driver error shaped like drizzle's: SQL in the message. */
const driverError = () =>
  new Error(`Failed query: insert into "properties" ("organization_id", "apn") values ($1, $2) ${SENTINEL}`);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.importFault = h.parseFault = h.usageFault = null;
  h.imported = 0;
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json({ limit: "5mb" }));
  const { registerPropertyRoutes } = await import("../../server/routes-properties");
  registerPropertyRoutes(a);
  return a;
}

/** Rows whose cells are all blank: the real parser finds no header at all. */
const NO_HEADER = ",,\n , \n";
const GOOD = "apn,county,state\n123-45,Lake,FL\n";

const post = async (path: string, csv: string) =>
  request(await app())
    .post(path)
    .attach("file", Buffer.from(csv), { filename: "props.csv", contentType: "text/csv" });

describe.each([["/api/properties/import"], ["/api/properties/import/preview"]])("POST %s", (path) => {
  it("a CSV with no header row: 400, the shared fixed copy, { reason: 'no_header' }", async () => {
    const res = await post(path, NO_HEADER);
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
    const res = await post(path, GOOD);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a plain Error worded like a CSV refusal is still a fault (class, not text)", async () => {
    process.env.NODE_ENV = "production";
    h.parseFault = new Error("CSV is empty: it needs a header row");
    const res = await post(path, GOOD);
    expect(res.status).toBe(500);
  });
});

describe("POST /api/properties/import — faults after the parse", () => {
  it("a driver error inside importProperties is a 500, never its SQL", async () => {
    process.env.NODE_ENV = "production";
    h.importFault = driverError();
    const res = await post("/api/properties/import", GOOD);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a usage-limit read that fails is a 500, not a 400 blaming the file", async () => {
    process.env.NODE_ENV = "production";
    h.usageFault = new Error(`usage read failed ${SENTINEL}`);
    const res = await post("/api/properties/import", GOOD);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    expect(h.imported).toBe(0);
  });

  it("vacuity: a good file imports through the same route (200, rows counted)", async () => {
    const res = await post("/api/properties/import", GOOD);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ totalRows: 1, successCount: 1 });
    expect(h.imported).toBe(1);
  });
});
