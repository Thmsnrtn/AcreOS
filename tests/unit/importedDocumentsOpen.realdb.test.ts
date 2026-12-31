/**
 * A document imported through the /import ZIP opens on the record it belongs
 * to, and undoing the import takes it back out (2026-12-21).
 *
 * The importer stored the bytes and an activity line, while the Documents panel
 * reads `uploaded_documents`: "3 imported" and nothing to open. Runs the real
 * worker, routes and access gate against a real database, with a recording S3
 * double so a download can be compared with what went in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("importedDocumentsOpen.realdb.test.ts");

const s3 = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>() }));
vi.mock("@aws-sdk/client-s3", () => {
  const command = (kind: string) =>
    class {
      kind = kind;
      constructor(public input: Record<string, unknown>) {}
    };
  class S3Client {
    async send(cmd: { kind: string; input: Record<string, unknown> }) {
      const key = String(cmd.input.Key);
      if (cmd.kind === "put") s3.objects.set(key, new Uint8Array(cmd.input.Body as Uint8Array));
      if (cmd.kind === "get") {
        const stored = s3.objects.get(key);
        if (!stored) throw new Error("NoSuchKey");
        return { Body: { transformToByteArray: async () => stored } };
      }
      return {};
    }
  }
  return {
    S3Client,
    PutObjectCommand: command("put"),
    GetObjectCommand: command("get"),
    DeleteObjectCommand: command("delete"),
    DeleteObjectsCommand: command("deleteMany"),
    ListObjectsV2Command: command("list"),
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/services/solene/verifyQueue", () => ({ enqueueVerifyDispatch: vi.fn(), buildImportVerifyCriteria: vi.fn() }));
// The real getOrCreateOrg (and the assigned-lead gate it chains) runs; only sign-in is replaced.
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { header(n: string): string | undefined; user?: unknown }, _res: unknown, next: () => void) => {
    const id = req.header("x-test-user") as string;
    req.user = { id, email: `${id}@imported-docs.test` };
    next();
  },
}));

const tag = `idoc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const owner = `${tag}-owner`;
const outsider = `${tag}-outsider`;
const va = `${tag}-va`;
const PDF = Buffer.from("%PDF-1.7\nthe deed\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let app: express.Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let orm: typeof import("drizzle-orm");
let jobs: typeof import("../../server/services/migrationJobs");
const orgs: number[] = [];
let propertyId = 0;
let leadId = 0;
let vaLeadId = 0;
const savedEnv: Record<string, string | undefined> = {};
const STORAGE = { DOCUMENTS_S3_BUCKET: "docs-test", AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" };

const get = (user: string, url: string) => request(app).get(url).set("x-test-user", user).buffer(true).parse((res, cb) => {
  const parts: Buffer[] = [];
  res.on("data", (c: Buffer) => parts.push(c));
  res.on("end", () => cb(null, Buffer.concat(parts)));
});
const json = async (user: string, url: string) => {
  const res = await request(app).get(url).set("x-test-user", user);
  return { status: res.status, body: res.body };
};
const undo = (user: string, jobId: number) => request(app).post(`/api/import/jobs/${jobId}/undo`).set("x-test-user", user);

async function importZip(entries: Array<{ name: string; data: Buffer }>) {
  // Born claimed: the queue is shared by every test file on this database.
  const [job] = await db.insert(s.importJobs)
    .values({ organizationId: orgs[0], userId: owner, kind: "documents", status: "running", filename: "docs.zip", payloadBytes: await jobs.buildZipArchive(entries), heartbeatAt: new Date() } as never)
    .returning();
  await jobs.runImportJob(job);
  return (await jobs.getImportJob(orgs[0], job.id))!;
}

describe.runIf(realDbAvailable)("documents imported through the ZIP", () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries(STORAGE)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    jobs = await import("../../server/services/migrationJobs");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-object-documents")).registerObjectDocumentRoutes(app);
    (await import("../../server/routes-import-export")).registerImportExportRoutes(app);
    for (const user of [owner, outsider]) {
      const [org] = await db.insert(s.organizations).values({ name: user, slug: user, ownerId: user, subscriptionTier: "scale" } as never).returning();
      orgs.push(org.id);
      await db.insert(s.teamMembers).values({ organizationId: org.id, userId: user, role: "owner", isActive: true } as never);
    }
    const [member] = await db.insert(s.teamMembers).values({ organizationId: orgs[0], userId: va, role: "va", isActive: true } as never).returning();
    [{ id: propertyId }] = await db.insert(s.properties)
      .values({ organizationId: orgs[0], apn: "123-45-678", county: "Travis", state: "TX", sizeAcres: "1" } as never).returning();
    const lead = async (email: string, over = {}) =>
      (await db.insert(s.leads).values({ organizationId: orgs[0], firstName: "Ada", lastName: tag, email, ...over } as never).returning())[0].id;
    leadId = await lead(`Ada@${tag}.test`);
    vaLeadId = await lead(`Bea@${tag}.test`, { assignedTo: member.id });
  }, 120_000);

  beforeEach(async () => {
    await db.delete(s.uploadedDocuments).where(orm.inArray(s.uploadedDocuments.organizationId, orgs));
    for (const t of [s.activityLog, s.activityEvents, s.legalHolds]) await db.delete(t).where(orm.inArray(t.organizationId, orgs));
    s3.objects.clear();
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const { pool } = await import("../../server/db");
    for (const t of [s.uploadedDocuments, s.activityLog, s.activityEvents, s.legalHolds, s.auditLog, s.importJobs, s.properties, s.leads, s.teamMembers]) {
      await db.delete(t).where(orm.inArray(t.organizationId, orgs)).catch(() => undefined);
    }
    await db.delete(s.organizations).where(orm.inArray(s.organizations.id, orgs)).catch(() => undefined);
    await pool.end();
  });

  const both = () =>
    importZip([
      { name: "property_123-45-678.pdf", data: PDF },
      { name: `lead_ada@${tag}.test.png`, data: PNG },
    ]);

  it("a property's file is in its Documents panel, opens byte for byte, and is on its timeline", async () => {
    const job = await both();
    expect(job).toMatchObject({ status: "completed", successCount: 2, errorCount: 0 });
    const list = (await json(owner, `/api/properties/${propertyId}/documents`)).body;
    expect(list).toMatchObject({ total: 1, storageAvailable: true });
    expect(list.documents[0]).toMatchObject({ fileName: "property_123-45-678.pdf", contentType: "application/pdf", byteSize: PDF.length, uploadedBy: owner });
    const file = await get(owner, `/api/properties/${propertyId}/documents/${list.documents[0].id}/download`);
    expect(file.status).toBe(200);
    expect(file.body.equals(PDF)).toBe(true);
    const events = await db.select().from(s.activityEvents).where(orm.eq(s.activityEvents.organizationId, orgs[0]));
    expect(events.map((e) => [e.entityType, e.entityId, e.eventType])).toEqual([["property", propertyId, "document_uploaded"]]);
  });

  it("a file damaged in the ZIP is named, and the others are kept", async () => {
    const zip = await jobs.buildZipArchive([{ name: `lead_ada@${tag}.test.png`, data: Buffer.from("photo ".repeat(60)) }, { name: "property_123-45-678.pdf", data: PDF }]);
    zip[30 + `lead_ada@${tag}.test.png`.length + 3] ^= 0xff;
    const [row] = await db.insert(s.importJobs)
      .values({ organizationId: orgs[0], userId: owner, kind: "documents", status: "running", filename: "docs.zip", payloadBytes: zip, heartbeatAt: new Date() } as never)
      .returning();
    await jobs.runImportJob(row);
    const job = (await jobs.getImportJob(orgs[0], row.id))!;
    expect(job).toMatchObject({ status: "completed", successCount: 1, errorCount: 1 });
    expect(job.errors![0].error).toContain(`lead_ada@${tag}.test.png is damaged in the ZIP`);
  });

  it("a lead's file is listed on the lead and opens, as an attachment of the type its bytes are", async () => {
    await both();
    const list = (await json(owner, `/api/leads/${leadId}/documents`)).body;
    expect(list).toMatchObject({ total: 1, storageAvailable: true, documents: [{ fileName: `lead_ada@${tag}.test.png`, byteSize: PNG.length }] });
    const file = await get(owner, `/api/leads/${leadId}/documents/${list.documents[0].id}/download`);
    expect(file.body.equals(PNG)).toBe(true);
    expect(file.headers["content-type"]).toMatch(/^image\/png/);
    expect(file.headers["content-disposition"]).toMatch(/^attachment;/);
  });

  it("another organization, and a member not assigned the lead, get the lead's own 404", async () => {
    await importZip([{ name: `lead_ada@${tag}.test.png`, data: PNG }, { name: `lead_bea@${tag}.test.pdf`, data: PDF }]);
    const [doc] = (await json(owner, `/api/leads/${leadId}/documents`)).body.documents;
    for (const user of [outsider, va]) {
      expect((await json(user, `/api/leads/${leadId}/documents`)).status, user).toBe(404);
      expect((await get(user, `/api/leads/${leadId}/documents/${doc.id}/download`)).status, user).toBe(404);
    }
    // Their own lead opens, and does not open the other lead's file under it.
    expect((await json(va, `/api/leads/${vaLeadId}/documents`)).body.total).toBe(1);
    expect((await get(va, `/api/leads/${vaLeadId}/documents/${doc.id}/download`)).status).toBe(404);
  });

  it("undo takes that import's files out, everywhere, and nothing else", async () => {
    const kept = await importZip([{ name: "property_123-45-678.pdf", data: PDF }]);
    const job = await both();
    expect((await undo(outsider, job.id)).status, "another organization's import").toBe(404);
    const res = await undo(owner, job.id);
    expect(res.body).toEqual({ removed: 2, keptOnHold: 0 });
    expect((await json(owner, `/api/properties/${propertyId}/documents`)).body.total, "the earlier import's file stays").toBe(1);
    expect((await json(owner, `/api/leads/${leadId}/documents`)).body.total).toBe(0);
    const manifest = await jobs.buildFilesManifestCsv(orgs[0], []);
    expect(manifest.split("\n").slice(1).map((l) => l.split(",").slice(0, 2).join())).toEqual(["imported_document,property"]);
    const events = await db.select().from(s.activityEvents).where(orm.eq(s.activityEvents.organizationId, orgs[0])).orderBy(s.activityEvents.id);
    expect(events.map((e) => [/import was undone/.test(e.description), !!e.metadata?.documentUrl])).toEqual([[false, true], [true, false]]);
    expect((await undo(owner, job.id)).body.message).toMatch(/already undone/);
    expect(kept.status).toBe("completed");
  });

  it("undo keeps the files of a record under a legal hold, says so, and can be run again after it", async () => {
    const job = await both();
    const [hold] = await db.insert(s.legalHolds)
      .values({ organizationId: orgs[0], caseRef: tag, scope: "lead_specific", scopeIds: [String(leadId)], status: "active", createdBy: owner, description: "x", reason: "x" } as never).returning();
    expect((await undo(owner, job.id)).body).toEqual({ removed: 1, keptOnHold: 1 });
    expect((await json(owner, `/api/leads/${leadId}/documents`)).body.total).toBe(1);
    await db.delete(s.legalHolds).where(orm.eq(s.legalHolds.id, hold.id));
    expect((await undo(owner, job.id)).body).toEqual({ removed: 1, keptOnHold: 0 });
  });

  it("refuses, with a reason, a file it cannot attach to one live record", async () => {
    await db.insert(s.properties).values([
      { organizationId: orgs[0], apn: "9-9-999", county: "Travis", state: "TX", sizeAcres: "1" },
      { organizationId: orgs[0], apn: "9-9-999", county: "Hays", state: "TX", sizeAcres: "1" },
      { organizationId: orgs[0], apn: "8-8-888", county: "Hays", state: "TX", sizeAcres: "1", status: "deleted" },
    ] as never);
    const job = await importZip([
      { name: "property_9-9-999.pdf", data: PDF },
      { name: "property_8-8-888.pdf", data: PDF },
      { name: "property_123-45-678.pdf", data: Buffer.alloc(0) },
    ]);
    expect(job).toMatchObject({ successCount: 0, errorCount: 3 });
    expect(job.errors.map((e) => e.error).join("\n")).toMatch(/More than one property has APN 9-9-999[\s\S]*No property with APN 8-8-888[\s\S]*is empty/);
    expect(s3.objects.size).toBe(0);
  });

  it("the full export carries an imported file once", async () => {
    await both();
    const manifest = await jobs.buildFilesManifestCsv(orgs[0], []);
    // One line per file: the property's is both an import and an uploaded document.
    expect(manifest.split("\n").slice(1).map((l) => l.split(",")[0])).toEqual(["imported_document", "imported_document"]);
  });
});
