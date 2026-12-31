/**
 * DEFECT-0164 — an upload with nowhere to keep its bytes is refused, never
 * reported as stored.
 *
 * Rehab photos (lender-draw and tax-basis evidence) and DriveMode field
 * photos each wrote a row pointing at a key or /uploads/... URL that nothing
 * serves, dropped the bytes, and answered success ("N photo(s) uploaded",
 * "Saved to the lead."). The field-scout voice memo fallback answered 200
 * "pending" over audio nothing kept. Each is now a 503 that says what
 * happened, with no row written.
 *
 * Founder ruling 2026-09-29 #1 chose AWS S3. This file pins the side where the
 * store is NOT configured (DOCUMENTS_S3_BUCKET + AWS credentials absent);
 * `uploadsWithStorageAreKept.test.ts` pins the configured side.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  inserts: 0,
  createFieldScoutPhoto: vi.fn(),
  findFieldScoutPhotoByHash: vi.fn(async () => null),
}));

const FILE = { buffer: Buffer.from([0xff, 0xd8, 0xff]), mimetype: "image/jpeg", originalname: "a.jpg", size: 3 };

vi.mock("../../server/middleware/fileUploadSecurity", () => {
  const withFiles = (_req: unknown, _res: unknown, next: () => void) => {
    (_req as { files: unknown[] }).files = [FILE];
    next();
  };
  const withFile = (_req: unknown, _res: unknown, next: () => void) => {
    (_req as { file: unknown }).file = FILE;
    next();
  };
  return {
    createUploadMiddleware: () => ({ array: () => withFiles, single: () => withFile }),
    validateFileMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7 };
    n();
  },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => {
  const select = () => {
    const q: Record<string, unknown> = {};
    q.from = () => q;
    q.where = () => Object.assign(Promise.resolve([{ id: "r1" }]), { orderBy: async () => [] });
    return q;
  };
  const insert = () => {
    h.inserts++;
    return { values: () => ({ returning: async () => [{ id: "p1" }] }) };
  };
  return { db: { select, insert, update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }) } };
});
vi.mock("../../server/storage", () => ({
  db: {},
  storage: {
    getLead: async () => ({ id: 5 }),
    createFieldScoutPhoto: h.createFieldScoutPhoto,
    findFieldScoutPhotoByHash: h.findFieldScoutPhotoByHash,
  },
}));
vi.mock("../../server/services/imagePipeline", () => ({
  processUploadedImage: async () => ({ hash: "abc", stripped: Buffer.from([1]), variants: {} }),
}));

import { registerRehabPhotoRoutes } from "../../server/routes-rehab-photos";
import fieldScoutRouter from "../../server/routes-field-scout";

const app = express();
app.use(express.json());
registerRehabPhotoRoutes(app);
app.use("/api", (req, _res, next) => {
  (req as unknown as { organization: unknown }).organization = { id: 7 };
  next();
}, fieldScoutRouter);

beforeEach(() => {
  h.inserts = 0;
  h.createFieldScoutPhoto.mockReset();
  delete process.env.OPENAI_API_KEY;
  // The unconfigured side, whatever the machine running the suite has set.
  delete process.env.DOCUMENTS_S3_BUCKET;
});

describe("DEFECT-0164 — rehab photos", () => {
  it("refuses the upload with a 503 and writes no row (was: 201 over dropped bytes)", async () => {
    const res = await request(app).post("/api/rehabs/r1/photos");
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/was not saved/);
    expect(h.inserts).toBe(0);
  });

  it("the list says the files behind existing records were not kept", async () => {
    const res = await request(app).get("/api/rehabs/r1/photos");
    expect(res.status).toBe(200);
    expect(res.body.storageAvailable).toBe(false);
  });
});

describe("DEFECT-0164 — DriveMode field photos", () => {
  it("refuses with a 503 and creates no photo record (was: 200 'Saved to the lead.')", async () => {
    const res = await request(app).post("/api/leads/5/photos");
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/was not saved/);
    expect(h.createFieldScoutPhoto).not.toHaveBeenCalled();
  });
});

describe("DEFECT-0164 — voice memo fallback", () => {
  it("no transcriber is a 503 that says the recording was not kept (was: 200 'pending')", async () => {
    const res = await request(app).post("/api/voice/transcribe");
    expect(res.status).toBe(503);
    expect(res.body).not.toHaveProperty("pending");
    expect(res.body.message).toMatch(/not kept/);
  });
});

// ── Population ───────────────────────────────────────────────────────────────
// The two routes above were found by reading the upload sites one by one. A
// new upload route must be CLASSIFIED here before it can ship: a file that
// accepts bytes and is not in this register fails the gate.
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
type Verdict = "kept-in-store-or-refused" | "parsed-not-kept" | "stored-in-db";
const UPLOAD_SITES: Record<string, Verdict> = {
  "server/routes-rehab-photos.ts": "kept-in-store-or-refused",
  "server/routes-field-scout.ts": "kept-in-store-or-refused", // photos; its voice memo is transcribed or 503
  "server/routes-move-inspections.ts": "kept-in-store-or-refused", // inspection photos: 503 before any write (inspectionRecords.realdb.test.ts)
  "server/routes-properties.ts": "parsed-not-kept", // CSV import
  "server/routes-leads.ts": "parsed-not-kept", // CSV import
  "server/routes-import-export.ts": "parsed-not-kept", // CSV / ZIP jobs: payload in the row; documents to S3 or refused (DEFECT-0143)
  "server/routes-bid-estimates.ts": "parsed-not-kept", // bid PDF text extraction
  "server/routes-ai.ts": "parsed-not-kept", // voice → transcript
  "server/routes-founder-life-cockpit.ts": "stored-in-db", // encrypted vault bytea
  "server/routes-object-documents.ts": "kept-in-store-or-refused", // deal documents (doc store): bytes to the document store or 503 before any write
};

describe("DEFECT-0164 — every upload site is classified", () => {
  // 'server/*.ts' — 'server/**/*.ts' skips every top-level server file.
  const files = execSync("git ls-files 'server/*.ts'", { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes(".test.") && f !== "server/middleware/fileUploadSecurity.ts");
  const found = files.filter((f) => {
    const src = stripComments(readFileSync(resolve(ROOT, f), "utf8"));
    return /createUploadMiddleware\(|\bmulter\(/.test(src);
  });

  it("the scan read the whole server tree (population floor)", () => {
    expect(files).toContain("server/routes.ts");
    expect(files.length).toBeGreaterThan(1000);
  });

  it("no upload site exists outside the register", () => {
    expect(found.filter((f) => !(f in UPLOAD_SITES))).toEqual([]);
  });

  for (const [file, verdict] of Object.entries(UPLOAD_SITES)) {
    it(`${file} is still an upload site (vacuity) and honours '${verdict}'`, () => {
      expect(found).toContain(file);
      if (verdict === "kept-in-store-or-refused") {
        const src = stripComments(readFileSync(resolve(ROOT, file), "utf8"));
        // Two storage backends honour this verdict, each with its own
        // refuse-before-write gate + persist call: rehab/field photos
        // (photoStorageAvailable/persistPhotoBytes) and the deal document
        // store (documentStorageAvailable/storeObjectDocument). An entry
        // must match ONE backend's pair in full.
        const photoPair = /photoStorageAvailable\(\)/.test(src) && /persistPhotoBytes\(/.test(src);
        const documentPair = /documentStorageAvailable\(\)/.test(src) && /storeObjectDocument\(/.test(src);
        expect(photoPair || documentPair).toBe(true);
      }
    });
  }
});

// ── The offline queue ────────────────────────────────────────────────────────
// Audit follow-up: the service worker queued DriveMode's multipart photo
// under the /api/leads prefix via request.text() — mangling the JPEG — and
// answered 202 "Saved offline", which DriveMode toasted as "Saved to the lead."
describe("DEFECT-0164 — the service worker never queues a multipart body", () => {
  const sw = readFileSync(resolve(ROOT, "client/public/sw.js"), "utf8");
  const routes = sw.match(/const OFFLINE_QUEUEABLE = \[[\s\S]*?\n\];/)?.[0];
  const fn = sw.match(/function isOfflineQueueable\([\s\S]*?\n\}/)?.[0];
  const isOfflineQueueable = new Function(`${routes}\n${fn}\nreturn isOfflineQueueable;`)() as (
    m: string,
    p: string,
    ct: string | null,
  ) => boolean;

  it("the predicate was located (vacuity)", () => {
    expect(routes).toBeTruthy();
    expect(fn).toBeTruthy();
    expect(sw).toMatch(/if \(isOfflineQueueable\(request\.method, url\.pathname, request\.headers\.get\('content-type'\)\)\)/);
  });

  // 2026-12-31: the queue names four exact saves now, so "a JSON save is still
  // queued" is shown by those, and the photo case uses a path that IS on the
  // list, so only its multipart body can be what refuses it.
  it("a multipart body is not queued, even to a queued path; the same path with JSON is", () => {
    expect(isOfflineQueueable("POST", "/api/leads/5/photos", "multipart/form-data; boundary=x")).toBe(false);
    expect(isOfflineQueueable("POST", "/api/field-scout/quick-add", "multipart/form-data; boundary=x")).toBe(false);
    expect(isOfflineQueueable("POST", "/api/field-scout/quick-add", "application/json")).toBe(true);
  });
});
