/**
 * The files on a deal, a property or a bought note follow the same
 * who-can-see rule as its generated documents (2026-12-31): a person limited to
 * their own leads gets the same "not found" as for a record that isn't there.
 *
 * Real routes, real sign-in gate and role lookup, real database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("recordFilesFollowTheirRecord.realdb.test.ts");
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const s3 = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>(), calls: 0 }));
vi.mock("@aws-sdk/client-s3", () => {
  const command = (kind: string) =>
    class {
      kind = kind;
      constructor(public input: Record<string, unknown>) {}
    };
  class S3Client {
    async send(cmd: { kind: string; input: Record<string, unknown> }) {
      s3.calls += 1;
      const key = String(cmd.input.Key);
      if (cmd.kind === "put") s3.objects.set(key, new Uint8Array(cmd.input.Body as Uint8Array));
      if (cmd.kind === "get") return { Body: { transformToByteArray: async () => s3.objects.get(key) } };
      return {};
    }
  }
  return { S3Client, PutObjectCommand: command("put"), GetObjectCommand: command("get"), DeleteObjectCommand: command("delete"), DeleteObjectsCommand: command("deleteMany"), ListObjectsV2Command: command("list") };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { header(n: string): string | undefined; user?: unknown }, _res: unknown, next: () => void) => {
    const id = req.header("x-test-user") as string;
    req.user = { id, email: `${id}@record-files.test` };
    next();
  },
}));

const tag = `rff${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const owner = `${tag}-owner`;
const va = `${tag}-va`;
const PDF = Buffer.from("%PDF-1.7\nthe contract\n");
const STORAGE = { DOCUMENTS_S3_BUCKET: "docs-test", AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" };

let app: express.Express;
let db: typeof import("../../server/db").db;
let orgId = 0;
/** Per record: one on a lead the limited person holds, one on somebody else's, one on nobody's. */
const paths: Record<"mine" | "theirs", string[]> = { mine: [], theirs: [] };

const upload = (user: string, base: string) =>
  request(app).post(base).set("x-test-user", user).attach("file", PDF, { filename: "contract.pdf", contentType: "application/pdf" });
const list = (user: string, base: string) => request(app).get(base).set("x-test-user", user);
const open = (user: string, base: string, id: string) => request(app).get(`${base}/${id}/download`).set("x-test-user", user);

describe.runIf(realDbAvailable)("files on a record", () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries(STORAGE)) vi.stubEnv(k, v);
    ({ db } = await import("../../server/db"));
    const s = await import("../../shared/schema");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-object-documents")).registerObjectDocumentRoutes(app);
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: owner, subscriptionTier: "scale" } as never).returning();
    orgId = org.id;
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId: owner, role: "owner", isActive: true } as never);
    const [member] = await db.insert(s.teamMembers).values({ organizationId: orgId, userId: va, role: "va", isActive: true } as never).returning();
    for (const whose of ["mine", "theirs"] as const) {
      const [lead] = await db.insert(s.leads)
        .values({ organizationId: orgId, firstName: whose, lastName: tag, assignedTo: whose === "mine" ? member.id : null } as never).returning();
      const [property] = await db.insert(s.properties)
        .values({ organizationId: orgId, sellerId: lead.id, apn: `${tag}-${whose}`, county: "Travis", state: "TX", sizeAcres: "1" } as never).returning();
      const [deal] = await db.insert(s.deals)
        .values({ organizationId: orgId, propertyId: property.id, type: "acquisition", status: "negotiating" } as never).returning();
      const [note] = await db.insert(s.acquiredNotes)
        .values({
          organizationId: orgId, propertyId: property.id, noteNumber: `${tag}-${whose}`, payerName: whose,
          originalPrincipalCents: 1_000_000, currentBalanceCents: 900_000, interestRateBps: 900, termMonths: 120, paymentAmountCents: 12_668,
          paymentDueDay: 1, originationDate: "2025-01-01", maturityDate: "2035-01-01", acquisitionDate: "2026-01-01", acquisitionPriceCents: 800_000,
        } as never).returning();
      paths[whose] = [`/api/properties/${property.id}/documents`, `/api/deals/${deal.id}/documents`, `/api/notes/${note.id}/documents`];
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await deleteOrgRows(db, [orgId]);
  });

  it("someone limited to their own leads can't list, add or open files on the others", async () => {
    for (const base of paths.theirs) {
      const added = await upload(owner, base);
      expect(added.status, `${base} ${JSON.stringify(added.body)}`).toBe(201);
      const [doc] = (await list(owner, base)).body.documents;

      const touched = s3.calls;
      for (const res of [await list(va, base), await upload(va, base), await open(va, base, doc.id)]) {
        expect(res.status, `${base} ${JSON.stringify(res.body)}`).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain("contract.pdf");
      }
      expect(s3.calls, "nothing was stored or read for them").toBe(touched);
      expect((await list(owner, base)).body.total).toBe(1);
      expect((await open(owner, base, doc.id)).status).toBe(200);
    }
  });

  it("on their own lead's records, all three work", async () => {
    for (const base of paths.mine) {
      expect((await upload(va, base)).status, base).toBe(201);
      const [doc] = (await list(va, base)).body.documents;
      expect((await open(va, base, doc.id)).status, base).toBe(200);
    }
  });
});
