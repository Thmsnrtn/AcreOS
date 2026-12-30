/**
 * A document sent for signature can be taken back, against a REAL database and
 * over the real routes. A signing link carries no expiry of its own, so each
 * case opens the signer's own link afterwards: the status alone proves nothing.
 *
 * SYNTHETIC data only; every run uses its own tagged organizations.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("documentsComeBackFromSigning.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Signing in is the only thing stubbed on the way to the real org middleware.
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => {
    req.user = { id: req.headers["x-test-user"] };
    next();
  },
}));

const tag = `dcbs${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const OWNER = `${tag}-owner`;
let app: express.Express;
let orgId = 0;
let otherOrgId = 0;

async function tables() {
  const { db } = await import("../../server/db");
  const s = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return { db, s, eq };
}
const post = (url: string, body: object = {}, user = OWNER) => request(app).post(url).set("x-test-user", user).send(body);
const put = (id: number, body: object) => request(app).put(`/api/generated-documents/${id}`).set("x-test-user", OWNER).send(body);
const withdraw = (id: number, user = OWNER) => post(`/api/generated-documents/${id}/withdraw`, {}, user);

const paramsOf = (url: string) => {
  const u = new URL(url);
  return { path: `/api/public${u.pathname}`, s: u.searchParams.get("s")!, t: u.searchParams.get("t")! };
};
const open = async (url: string) => {
  const { path, s, t } = paramsOf(url);
  return request(app).get(path).query({ s, t });
};
async function sign(url: string, docId: number) {
  const page = await open(url);
  const { path, s, t } = paramsOf(url);
  await request(app).post("/api/public/sign/consent").send({
    docId, s, t, consentedHardwareRequirements: true, consentedPaperCopyRight: true, consentedWithdrawalRight: true, consentedContactUpdate: true, consentedScope: true,
  }).expect(200);
  return request(app).post(path).send({ s, t, signatureData: "data:,x", signatureType: "typed", consentGiven: true, viewedContentHash: page.body.document.contentHash });
}
const statusOf = async (id: number) => {
  const { db, s, eq } = await tables();
  return (await db.select({ status: s.generatedDocuments.status }).from(s.generatedDocuments).where(eq(s.generatedDocuments.id, id)))[0].status;
};

/** A purchase agreement out to a seller and a buyer. */
async function outForSignature() {
  const { db, s } = await tables();
  const [doc] = await db.insert(s.generatedDocuments).values({
    organizationId: orgId, name: "Purchase agreement", type: "purchase_agreement", content: "Price: $80,000.", status: "draft",
  }).returning();
  const sent = await post(`/api/generated-documents/${doc.id}/request-signature`, {
    signers: [{ name: "Sue Seller", email: "sue@example.com", role: "seller" }, { name: "Test Org", email: "", role: "buyer" }],
  });
  expect(sent.status, sent.text).toBe(200);
  const links = (sent.body.signingLinks as Array<{ url: string }>).map((l) => l.url);
  expect((await open(links[0])).status).toBe(200);
  return { id: doc.id, links };
}

describe.runIf(realDbAvailable)("a document comes back from signing — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

  beforeAll(async () => {
    const { db, s } = await tables();
    const orgs = await db.insert(s.organizations).values([
      { name: tag, slug: tag, ownerId: OWNER }, { name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-stranger` },
    ] as never).returning();
    [orgId, otherOrgId] = orgs.map((o: { id: number }) => o.id);
    await db.insert(s.teamMembers).values([
      { organizationId: orgId, userId: OWNER, displayName: "Ann Owner", role: "owner" },
      { organizationId: orgId, userId: `${tag}-viewer`, displayName: "Vee Viewer", role: "viewer" },
      { organizationId: otherOrgId, userId: `${tag}-stranger`, displayName: "Sam Stranger", role: "owner" },
    ]);
    app = express();
    app.use(express.json({ limit: "1mb" }));
    (await import("../../server/routes-public-sign")).registerPublicSignRoutes(app);
    (await import("../../server/routes-doc-system")).registerDocSystemRoutes(app);
  });

  afterAll(async () => {
    const { db } = await tables();
    await deleteOrgRows(db, [orgId, otherOrgId].filter(Boolean)).catch(() => undefined);
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("nobody has signed: the links stop, and the document is filed as cancelled", async () => {
    const x = await outForSignature();
    expect((await open(x.links[0])).body.organization, "the signing page names who sent it").toEqual({ name: tag });
    const r = await withdraw(x.id);
    expect(r.status, r.text).toBe(200);
    expect(r.body.document.status).toBe("cancelled");
    for (const l of x.links) expect((await open(l)).status).toBe(410);
    expect((await withdraw(x.id)).status).toBe(409);
  });

  it("one person signed: the other link stops, and the signature stays on file", async () => {
    const x = await outForSignature();
    expect((await sign(x.links[1], x.id)).status).toBe(200);
    expect((await withdraw(x.id)).status).toBe(200);
    expect((await open(x.links[0])).status).toBe(410);
    expect(await statusOf(x.id)).toBe("partially_signed");
    const { storage } = await import("../../server/storage");
    expect(await storage.getDocumentSignatures(orgId, x.id)).toHaveLength(1);
  });

  it("everyone signed: it can't be withdrawn", async () => {
    const x = await outForSignature();
    for (const l of x.links) expect((await sign(l, x.id)).status).toBe(200);
    const r = await withdraw(x.id);
    expect([r.status, r.body.message]).toEqual([409, "Everyone has already signed this document, so it can't be withdrawn."]);
    expect(await statusOf(x.id)).toBe("signed");
  });

  it("a viewer, another organization and a draft are refused, and the links go on working", async () => {
    const x = await outForSignature();
    expect((await withdraw(x.id, `${tag}-viewer`)).status).toBe(403);
    expect((await withdraw(x.id, `${tag}-stranger`)).status).toBe(404);
    expect((await open(x.links[0])).status).toBe(200);
    const { db, s } = await tables();
    const [draft] = await db.insert(s.generatedDocuments).values({ organizationId: orgId, name: "Draft", type: "purchase_agreement", content: "x", status: "draft" }).returning();
    expect((await withdraw(draft.id)).status).toBe(409);
  });

  it("an assignment's contract is withdrawn from the assignment, which also takes its fee off the books", async () => {
    const x = await outForSignature();
    const { db, s, eq } = await tables();
    const [p] = await db.insert(s.properties).values({ organizationId: orgId, apn: `${tag}-2`, county: "Travis", state: "TX", sizeAcres: "1", status: "under_contract" } as never).returning();
    const [d] = await db.insert(s.deals).values({ organizationId: orgId, propertyId: p.id, type: "acquisition", status: "in_escrow" } as never).returning();
    const [a] = await db.insert(s.contractAssignments).values({
      organizationId: orgId, dealId: d.id, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, status: "sent_for_signature", generatedDocumentId: x.id,
    } as never).returning();
    const r = await withdraw(x.id);
    expect([r.status, r.body.message]).toEqual([409, expect.stringContaining("Cancel the assignment")]);
    expect((await open(x.links[0])).status).toBe(200);
    // Once that assignment is history it no longer holds the document.
    await db.update(s.contractAssignments).set({ status: "cancelled" }).where(eq(s.contractAssignments.id, a.id));
    expect((await withdraw(x.id)).status).toBe(200);
  });

  it.each(["cancelled", "archived", "draft"])("filing it as %s by an edit ends its links too", async (status) => {
    const x = await outForSignature();
    const r = await put(x.id, { status });
    expect(r.status, r.text).toBe(200);
    expect(await statusOf(x.id)).toBe(status);
    for (const l of x.links) expect((await open(l)).status).toBe(410);
  });

  it("a rename leaves the links alone", async () => {
    const x = await outForSignature();
    await put(x.id, { name: "Renamed" }).expect(200);
    expect((await open(x.links[0])).status).toBe(200);
  });

  it("a corrected lease stops the links of the one it replaces", async () => {
    const { db, s, eq } = await tables();
    const { createLeaseSignaturePacket } = await import("../../server/services/rental/leaseSigningPacket");
    const [p] = await db.insert(s.properties).values({ organizationId: orgId, apn: `${tag}-1`, county: "Travis", state: "TX", sizeAcres: "1", status: "owned" } as never).returning();
    const [lease] = await db.insert(s.rentalLeases).values({ organizationId: orgId, propertyId: p.id, startDate: "2027-01-01", monthlyRentCents: 150_000, state: "TX" } as never).returning();
    const send = (body: string, n: number) => createLeaseSignaturePacket({
      organizationId: orgId, leaseId: lease.id, propertyId: p.id, userId: OWNER, appBaseUrl: "http://localhost:5000",
      packet: {
        title: "Lease", bodyMarkdown: body, blocking: [], warnings: [], templateVersion: "t", disclosureVersion: "d",
        signers: [{ id: `tenant-${n}`, name: "Tess Tenant", email: "tess@example.com", role: "tenant", order: 1 }],
      } as never,
    });
    const first = await send("Rent: $1,500.", 1);
    expect((await open(first.links[0].url)).status).toBe(200);
    const second = await send("Rent: $1,550.", 2);
    expect((await open(first.links[0].url)).status).toBe(410);
    expect((await open(second.links[0].url)).status).toBe(200);
    const [row] = await db.select().from(s.rentalLeases).where(eq(s.rentalLeases.id, lease.id));
    expect(row.signingDocumentId).toBe(second.documentId);
  });
});
