/**
 * Two catch-alls answered a fault with the error's own text as a 400.
 *
 * 1. POST /api/import/communications decided "the upload is over the row cap"
 *    by asking whether ANY error's message contained "exceeds maximum", then
 *    echoed that message. Postgres says exactly those words about itself —
 *    "index row size 3456 exceeds maximum 2712 for index …" — so a driver
 *    error naming an index reached the client as a 400. The cap is now a class
 *    (`ImportTooLargeError`, thrown by createImportJob) answered with the
 *    route's own copy; every other failure is a fault (500, generic body),
 *    whatever its text says.
 *
 * 2. POST /api/offers/batch answered every failure outside its refusal with
 *    `err.message` as a 400. The refusal (`OfferBatchUnavailableError`) is the
 *    only client-facing answer; anything else is a fault.
 *
 * 500 assertions run under NODE_ENV=production, because Errors.internal
 * deliberately echoes the message outside production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({
  importJob: vi.fn(),
  offerBatch: vi.fn(),
  file: null as null | { size: number; originalname: string; buffer: Buffer },
}));

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _s: any, n: any) => {
    req.user = { id: "1" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _s: any, n: any) => {
    req.organization = { id: 7, name: "Org" };
    n();
  },
}));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/middleware/fileUploadSecurity", () => ({
  createUploadMiddleware: () => ({
    single: () => (req: any, _s: any, n: any) => {
      if (H.file) req.file = H.file;
      n();
    },
    array: () => (_q: any, _s: any, n: any) => n(),
  }),
  validateFileMiddleware: () => (_q: any, _s: any, n: any) => n(),
}));
vi.mock("../../server/services/migrationJobs", async (importOriginal) => ({
  // The real class and cap stay; only the job write is driven.
  ...(await importOriginal<typeof import("../../server/services/migrationJobs")>()),
  createImportJob: (...a: unknown[]) => H.importJob(...a),
}));
vi.mock("../../server/services/offerBatchService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/offerBatchService")>()),
  createOfferBatch: (...a: unknown[]) => H.offerBatch(...a),
}));

import { registerImportExportRoutes } from "../../server/routes-import-export";
import { registerAnalyticsRoutes } from "../../server/routes-analytics";
import { ImportTooLargeError, MAX_IMPORT_ROWS } from "../../server/services/migrationJobs";
import { OfferBatchUnavailableError } from "../../server/services/offerBatchService";

function app() {
  const a = express();
  a.use(express.json());
  registerImportExportRoutes(a);
  registerAnalyticsRoutes(a);
  return a;
}

const DRIVER = 'index row size 3456 exceeds maximum 2712 for index "import_jobs_payload_idx"';
const CAP_COPY = `CSV file exceeds maximum of ${MAX_IMPORT_ROWS.toLocaleString()} rows. Please split into smaller files.`;

beforeEach(() => {
  H.importJob.mockReset();
  H.offerBatch.mockReset();
  H.file = { size: 64, originalname: "comms.csv", buffer: Buffer.from("leadEmail,channel,body\n") };
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/import/communications — the row cap is a class, not a substring", () => {
  it("answers the cap with the route's own copy (400)", async () => {
    H.importJob.mockRejectedValue(new ImportTooLargeError(MAX_IMPORT_ROWS + 9));
    const r = await request(app()).post("/api/import/communications");
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(CAP_COPY);
  });

  it("answers a driver error that SAYS 'exceeds maximum' as a fault (500), never its text", async () => {
    vi.stubEnv("NODE_ENV", "production");
    H.importJob.mockRejectedValue(new Error(DRIVER));
    const r = await request(app()).post("/api/import/communications");
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("import_jobs_payload_idx");
    expect(JSON.stringify(r.body)).not.toContain("exceeds maximum");
  });

  it("does not take the cap's own wording from a plain Error as the cap", async () => {
    H.importJob.mockRejectedValue(new Error(new ImportTooLargeError(MAX_IMPORT_ROWS + 1).message));
    const r = await request(app()).post("/api/import/communications");
    expect(r.status).toBe(500);
  });

  it("still queues a job when nothing fails (202)", async () => {
    H.importJob.mockResolvedValue({ id: 3, status: "queued", totalRows: 1, kind: "communications" });
    const r = await request(app()).post("/api/import/communications");
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ jobId: 3, kind: "communications" });
    expect(H.importJob).toHaveBeenCalledTimes(1);
  });
});

describe("createImportJob throws the class the route answers", () => {
  it("refuses an upload over the cap with ImportTooLargeError before any write", async () => {
    const { createImportJob } = await vi.importActual<typeof import("../../server/services/migrationJobs")>(
      "../../server/services/migrationJobs",
    );
    const rows = ["email"];
    for (let i = 0; i <= MAX_IMPORT_ROWS; i++) rows.push(`u${i}@example.com`);
    // db is an empty object: reaching the insert would throw a TypeError, not the cap.
    await expect(
      createImportJob({ organizationId: 7, userId: "1", kind: "leads", payload: Buffer.from(rows.join("\n")) }),
    ).rejects.toBeInstanceOf(ImportTooLargeError);
  });
});

describe("POST /api/offers/batch — the refusal is the only client-facing answer", () => {
  it("still answers the processing refusal as 400 with its reason", async () => {
    H.offerBatch.mockRejectedValue(new OfferBatchUnavailableError());
    const r = await request(app()).post("/api/offers/batch").send({ parcels: [], name: "b", pricingMatrix: [] });
    expect(r.status).toBe(400);
    expect(r.body.details).toEqual({ reason: "offer_batch_processing_unavailable" });
  });

  it("answers any other failure as a fault (500), never its text", async () => {
    vi.stubEnv("NODE_ENV", "production");
    H.offerBatch.mockRejectedValue(new Error('null value in column "pricing_matrix" of relation "offer_batches" violates not-null constraint'));
    const r = await request(app()).post("/api/offers/batch").send({ parcels: [], name: "b", pricingMatrix: [] });
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("offer_batches");
    expect(JSON.stringify(r.body)).not.toContain("pricing_matrix");
  });
});
