/**
 * A contract assigned to a buyer, against a REAL database built from this
 * repository, over the real routes and the real organization middleware.
 *
 *  - Closing a deal whose contract was assigned never makes the parcel owned
 *    and never fills a purchase price or date, whichever path closes it. The
 *    parcel goes back to "prospect" and its listings come down.
 *  - An unsigned assignment, a cancelled one and a double close still end as a
 *    purchase.
 *  - A buyer who backs out can be cancelled while the deal is open: the links
 *    stop working, the fee leaves "pending", the record stays, and the next
 *    buyer can be entered. After the close, no cancel.
 *  - The signing links can be shown again to someone who may send them, and to
 *    nobody else.
 *
 * SYNTHETIC data only; every run uses its own tagged organizations.
 */
import rateLimit from "express-rate-limit";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("assignedContracts.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Signing in is the only thing stubbed on the way to the real org middleware.
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => {
    req.user = { id: req.headers["x-test-user"] };
    next();
  },
}));

const tag = `asgc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const OWNER = `${tag}-owner`;
let org: any;
let otherOrg: any;
let app: express.Express;

const as = (user: string) => ({
  get: (url: string) => request(app).get(url).set("x-test-user", user),
  post: (url: string, body: object = {}) => request(app).post(url).set("x-test-user", user).send(body),
  put: (url: string, body: object) => request(app).put(url).set("x-test-user", user).send(body),
  patch: (url: string, body: object) => request(app).patch(url).set("x-test-user", user).send(body),
});
const me = as(OWNER);

async function tables() {
  const { db } = await import("../../server/db");
  const s = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return { db, s, eq };
}

let n = 0;
/** An $80,000 purchase in escrow on a parcel under contract, closing date past, with a live listing. */
async function escrowDeal(propertyExtra: Record<string, unknown> = {}) {
  const { db, s } = await tables();
  const [p] = await db.insert(s.properties).values({
    organizationId: org.id, apn: `${tag}-${++n}`, county: "Navajo", state: "AZ", sizeAcres: "10", status: "under_contract", ...propertyExtra,
  } as never).returning();
  const [d] = await db.insert(s.deals).values({
    organizationId: org.id, propertyId: p.id, type: "acquisition", status: "in_escrow", acceptedAmount: "80000", closingDate: new Date("2026-12-01T12:00:00Z"),
  } as never).returning();
  const [l] = await db.insert(s.propertyListings).values({
    organizationId: org.id, propertyId: p.id, title: "Lot", askingPrice: "95000", status: "active",
    syndicationTargets: [{ platform: "craigslist", status: "active" }],
  } as never).returning();
  return { dealId: d.id as number, propertyId: p.id as number, listingId: l.id as number };
}
async function assign(dealId: number, status = "signed", extra: Record<string, unknown> = {}) {
  const { db, s } = await tables();
  const [a] = await db.insert(s.contractAssignments).values({
    organizationId: org.id, dealId, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, status, ...extra,
  } as never).returning();
  return a.id as number;
}
async function parcel(id: number) {
  const { storage } = await import("../../server/storage");
  const p = (await storage.getProperty(org.id, id))!;
  return { status: p.status, purchasePrice: p.purchasePrice, purchaseDate: p.purchaseDate };
}
const NOT_HELD = { status: "prospect", purchasePrice: null, purchaseDate: null };
const BOUGHT = { status: "owned", purchasePrice: "80000", purchaseDate: new Date("2026-12-01T12:00:00Z") };
const listing = async (id: number) => {
  const { db, s, eq } = await tables();
  return (await db.select().from(s.propertyListings).where(eq(s.propertyListings.id, id)))[0];
};
const fees = async () => (await me.get("/api/finance/portfolio-summary")).body.assignmentFees;

describe.runIf(realDbAvailable)("contracts assigned to a buyer — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

  beforeAll(async () => {
    const { db, s } = await tables();
    [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: OWNER } as never).returning();
    [otherOrg] = await db.insert(s.organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-stranger` } as never).returning();
    await db.insert(s.teamMembers).values([
      { organizationId: org.id, userId: OWNER, displayName: "Ann Owner", role: "owner" },
      { organizationId: org.id, userId: `${tag}-viewer`, displayName: "Vee Viewer", role: "viewer" },
      { organizationId: otherOrg.id, userId: `${tag}-stranger`, displayName: "Sam Stranger", role: "owner" },
    ]);
    app = express();
    app.use(express.json({ limit: "1mb" }));
    (await import("../../server/routes-public-sign")).registerPublicSignRoutes(app);
    (await import("../../server/routes-deals")).registerDealRoutes(app);
    (await import("../../server/routes-doc-system")).registerDocSystemRoutes(app);
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
    (await import("../../server/routes-buyer-blasts")).registerBuyerBlastRoutes(app);
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app.use("/api/bulk", rateLimit({ windowMs: 60_000, limit: 10_000 }), isAuthenticated, getOrCreateOrg, (await import("../../server/routes-bulk")).default);
  });

  afterAll(async () => {
    const { db } = await tables();
    // Closing a deal writes its outcomes in the background.
    await new Promise((r) => setTimeout(r, 1500));
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, [org?.id, otherOrg?.id]).catch(() => undefined);
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  const doors: Array<[string, (id: number) => Promise<unknown>]> = [
    ["the deal page and the board (PUT)", (id) => me.put(`/api/deals/${id}`, { status: "closed" }).expect(200)],
    ["PATCH /stage", (id) => me.patch(`/api/deals/${id}/stage`, { stage: "closed" }).expect(200)],
    ["the swipe (advance-stage)", (id) => me.post(`/api/deals/${id}/advance-stage`).expect(200)],
    ["a bulk stage move", (id) => me.post("/api/deals/bulk-update", { ids: [id], updates: { status: "closed" } }).expect(200)],
    ["the bulk route", (id) => me.post("/api/bulk/deals/update", { ids: [id], updates: { status: "closed" } }).expect(200)],
    ["Pax", async (id) => {
      const { executeTool } = await import("../../server/ai/tools");
      await executeTool("update_deal", { deal_id: id, status: "closed" }, org, { userId: OWNER } as never);
    }],
    ["a workflow", async (id) => {
      const { workflowEngine } = await import("../../server/services/workflow-engine");
      const engine = workflowEngine as unknown as { executeUpdateRecord: (a: unknown, c: unknown) => Promise<unknown> };
      await engine.executeUpdateRecord(
        { id: "a1", type: "update_record", config: { entityType: "deal", updates: { status: "closed" } } },
        { organizationId: org.id, triggerData: { entityType: "deal", entityId: id }, variables: {} },
      );
    }],
    ["an agent action", async (id) => {
      const { executionEngine } = await import("../../server/services/executionEngine");
      await executionEngine.getActionExecutor("advance_deal_stage")!({ orgId: org.id, agentCodename: "test", action: "advance_deal_stage", input: { dealId: id, newStage: "closed" } });
    }],
  ];

  it.each(doors)("closed by %s, an assigned contract leaves the parcel not held and an ordinary purchase leaves it owned", async (_name, close) => {
    const { storage } = await import("../../server/storage");
    const assigned = await escrowDeal();
    await assign(assigned.dealId);
    const bought = await escrowDeal();
    await assign(bought.dealId, "draft");

    await close(assigned.dealId);
    await close(bought.dealId);
    expect((await storage.getDeal(org.id, assigned.dealId))?.status).toBe("closed");
    expect(await parcel(assigned.propertyId)).toEqual(NOT_HELD);
    expect((await listing(assigned.listingId)).status).toBe("withdrawn");
    expect((await listing(assigned.listingId)).syndicationTargets?.[0].status).toBe("manual_action_required");

    expect(await parcel(bought.propertyId)).toEqual(BOUGHT);
    expect((await listing(bought.listingId)).status).toBe("active");
  });

  it("the assigned parcel cannot be offered to buyers again", async () => {
    const d = await escrowDeal();
    await assign(d.dealId);
    const blast = () => me.post(`/api/properties/${d.propertyId}/blast-buyers`, { subject: "Lot", body: "A lot for sale", dryRun: true });
    expect((await blast()).status).not.toBe(400);
    await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
    const refused = await blast();
    expect(refused.status).toBe(400);
    expect(refused.body.message).toMatch(/not held/);
  });

  it.each(["draft", "doc_generated", "sent_for_signature", "cancelled"])("a %s assignment is not an assignment that happened: the close is a purchase", async (status) => {
    const d = await escrowDeal();
    await assign(d.dealId, status);
    await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(d.propertyId)).toEqual(BOUGHT);
  });

  it("another organization's signed assignment naming this deal changes nothing", async () => {
    const d = await escrowDeal();
    await assign(d.dealId, "signed", { organizationId: otherOrg.id });
    await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(d.propertyId)).toEqual(BOUGHT);
  });

  it("a double close is a purchase, with or without an assignment left on the deal", async () => {
    const { db, s } = await tables();
    const doubleClose = (propertyId: number, extra: Record<string, unknown> = {}) => db.insert(s.doubleCloseDeals).values({
      organizationId: org.id, propertyId, aSellerName: "Ann", aSidePurchasePriceCents: 8_000_000, status: "a_side_closed", ...extra,
    } as never);
    const plain = await escrowDeal();
    await doubleClose(plain.propertyId, { status: "planned" });
    await me.put(`/api/deals/${plain.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(plain.propertyId)).toEqual(BOUGHT);

    const both = await escrowDeal();
    await assign(both.dealId);
    await doubleClose(both.propertyId);
    await me.put(`/api/deals/${both.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(both.propertyId)).toEqual(BOUGHT);

    // A planned one, or one finished before this contract was assigned, says nothing about this close.
    const planned = await escrowDeal();
    await assign(planned.dealId);
    await doubleClose(planned.propertyId, { status: "planned" });
    await doubleClose(planned.propertyId, { status: "both_closed", updatedAt: new Date("2020-01-01T00:00:00Z") });
    await me.put(`/api/deals/${planned.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(planned.propertyId)).toEqual(NOT_HELD);

    // Both sides closed after the assignment: title was taken, whatever an older double close says.
    const finished = await escrowDeal();
    await assign(finished.dealId);
    await doubleClose(finished.propertyId, { status: "both_closed", updatedAt: new Date("2020-01-01T00:00:00Z") });
    await doubleClose(finished.propertyId, { status: "both_closed" });
    await me.put(`/api/deals/${finished.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(finished.propertyId)).toEqual(BOUGHT);
  });

  it("two signed assignments: a double close between them still counts, because the first one is the start", async () => {
    const { db, s } = await tables();
    const d = await escrowDeal();
    const [first, between, second] = ["2026-11-01", "2026-11-10", "2026-11-20"].map((day) => new Date(`${day}T12:00:00Z`));
    await assign(d.dealId, "signed", { createdAt: second });
    await assign(d.dealId, "signed", { createdAt: first });
    await db.insert(s.doubleCloseDeals).values({
      organizationId: org.id, propertyId: d.propertyId, aSellerName: "Ann", aSidePurchasePriceCents: 8_000_000, status: "a_side_closed", updatedAt: between,
    } as never);
    await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(d.propertyId)).toEqual(BOUGHT);
  });

  it("a parcel marked listed goes back too, unless a purchase date says it was bought; owned is left alone", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ status: "listed" }, "prospect"],
      [{ status: "listed", purchaseDate: new Date("2025-01-05T12:00:00Z") }, "listed"],
      [{ status: "owned" }, "owned"],
    ];
    for (const [before, after] of cases) {
      const d = await escrowDeal(before);
      await assign(d.dealId);
      await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
      expect((await parcel(d.propertyId)).status, JSON.stringify(before)).toBe(after);
    }
  });

  it("a price or date entered after the close is not written to the parcel as a purchase", async () => {
    const d = await escrowDeal();
    await assign(d.dealId);
    await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
    await me.put(`/api/deals/${d.dealId}`, { acceptedAmount: "81000", closingDate: "2026-12-02T12:00:00.000Z" }).expect(200);
    expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
  });

  it("Finance's assignment fees do not change with the parcel: pending while open, earned once closed", async () => {
    const d = await escrowDeal();
    const before = await fees();
    await assign(d.dealId);
    expect(await fees()).toMatchObject({ pendingCount: before.pendingCount + 1, pendingFees: before.pendingFees + 10_000, closedCount: before.closedCount });
    await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
    expect(await fees()).toMatchObject({ pendingCount: before.pendingCount, pendingFees: before.pendingFees, closedCount: before.closedCount + 1 });
  });

  // ── A buyer who backs out ─────────────────────────────────────────────────

  const BUYER_EMAIL = "buyer@example.com";
  /** An assignment whose document went out for signature over the real route. */
  async function outForSignature() {
    const { db, s } = await tables();
    const d = await escrowDeal();
    const [doc] = await db.insert(s.generatedDocuments).values({
      organizationId: org.id, dealId: d.dealId, name: "Assignment of contract", type: "assignment_of_contract", content: "Assignor assigns the contract to Assignee.", status: "draft",
    }).returning();
    const assignmentId = await assign(d.dealId, "doc_generated", { generatedDocumentId: doc.id });
    const sent = await me.post(`/api/generated-documents/${doc.id}/request-signature`, {
      signers: [{ name: "Test Org", email: "", role: "assignor" }, { name: "Cash Buyer LLC", email: BUYER_EMAIL, role: "assignee" }],
    });
    expect(sent.status, sent.text).toBe(200);
    return { ...d, docId: doc.id, assignmentId, links: sent.body.signingLinks as Array<{ signerId: string; name: string; url: string }> };
  }
  const paramsOf = (url: string) => { const u = new URL(url); return { path: `/api/public${u.pathname}`, s: u.searchParams.get("s")!, t: u.searchParams.get("t")! }; };
  const open = (url: string) => { const { path, s, t } = paramsOf(url); return request(app).get(path).query({ s, t }); };
  const consent = (url: string, docId: number) => {
    const { s, t } = paramsOf(url);
    return request(app).post("/api/public/sign/consent").send({
      docId, s, t, consentedHardwareRequirements: true, consentedPaperCopyRight: true, consentedWithdrawalRight: true, consentedContactUpdate: true, consentedScope: true,
    });
  };
  async function sign(url: string, docId: number) {
    const page = await open(url);
    await consent(url, docId).expect(200);
    const { path, s, t } = paramsOf(url);
    return request(app).post(path).send({ s, t, signatureData: "data:,x", signatureType: "typed", consentGiven: true, viewedContentHash: page.body.document.contentHash });
  }
  const cancel = (x: { dealId: number; assignmentId: number }, user = OWNER) => as(user).patch(`/api/deals/${x.dealId}/assignments/${x.assignmentId}`, { status: "cancelled" });
  const docRow = async (id: number) => {
    const { storage } = await import("../../server/storage");
    return (await storage.getGeneratedDocument(org.id, id))!;
  };
  const rowsOf = async (dealId: number) => (await me.get(`/api/deals/${dealId}/assignments`)).body as Array<{ id: number; status: string; endBuyerName: string }>;

  it("cancelling one out for signature stops its links; the next buyer is recorded and the old one stays", async () => {
    const x = await outForSignature();
    const buyerLink = x.links[1].url;
    expect((await open(buyerLink)).status).toBe(200);

    const r = await cancel(x);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ status: "cancelled", documentOutcome: "withdrawn" });
    expect((await docRow(x.docId)).status).toBe("cancelled");
    for (const l of x.links) expect((await open(l.url)).status).toBe(410);
    expect((await consent(buyerLink, x.docId)).status).toBe(410);
    const { path, s, t } = paramsOf(buyerLink);
    expect((await request(app).post(path).send({ s, t, signatureData: "data:,x", consentGiven: true })).status).toBe(410);
    expect((await me.post(`/api/generated-documents/${x.docId}/signing-links`)).status).toBe(409);

    expect((await me.post(`/api/deals/${x.dealId}/assignments`, { endBuyerName: "Second Buyer", assignmentFeeCents: 900_000 })).status).toBe(201);
    expect((await rowsOf(x.dealId)).map((a) => [a.endBuyerName, a.status]).sort()).toEqual([["Cash Buyer LLC", "cancelled"], ["Second Buyer", "draft"]]);
  });

  it("one party signed: the other link stops, and what was signed stays as it was", async () => {
    const x = await outForSignature();
    expect((await sign(x.links[1].url, x.docId)).status).toBe(200);
    const before = await docRow(x.docId);
    expect(before.status).toBe("partially_signed");

    // Only the signer who still has to sign is offered a link.
    const shown = await me.post(`/api/generated-documents/${x.docId}/signing-links`);
    expect(shown.body.signingLinks).toEqual([x.links[0]]);

    expect((await cancel(x)).body.documentOutcome).toBe("withdrawn");
    expect((await open(x.links[0].url)).status).toBe(410);
    const after = await docRow(x.docId);
    expect([after.status, after.content, after.signers]).toEqual(["partially_signed", before.content, before.signers]);
    const { storage } = await import("../../server/storage");
    expect(await storage.getDocumentSignatures(org.id, x.docId)).toHaveLength(1);
  });

  it("a signed assignment can be cancelled before the close: its fee leaves pending, the signed document is untouched, and the deal then closes as a purchase", async () => {
    const x = await outForSignature();
    for (const l of x.links) expect((await sign(l.url, x.docId)).status).toBe(200);
    expect((await rowsOf(x.dealId))[0].status).toBe("signed");
    const signedDoc = await docRow(x.docId);
    const pending = await fees();

    expect((await cancel(x)).body).toMatchObject({ status: "cancelled", documentOutcome: "signed" });
    expect(await docRow(x.docId)).toEqual(signedDoc);
    expect(await fees()).toMatchObject({ pendingCount: pending.pendingCount - 1, pendingFees: pending.pendingFees - 10_000, closedCount: pending.closedCount });
    await me.put(`/api/deals/${x.dealId}`, { status: "closed" }).expect(200);
    expect(await parcel(x.propertyId)).toEqual(BOUGHT);
  });

  it("once the deal is closed it cannot be cancelled or un-signed; a cancelled one cannot be brought back", async () => {
    const d = await escrowDeal();
    const assignmentId = await assign(d.dealId);
    await me.put(`/api/deals/${d.dealId}`, { status: "closed" }).expect(200);
    const refused = await cancel({ ...d, assignmentId });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/closed/);
    expect((await me.patch(`/api/deals/${d.dealId}/assignments/${assignmentId}`, { status: "draft" })).status).toBe(409);
    expect((await rowsOf(d.dealId))[0].status).toBe("signed");

    const e = await escrowDeal();
    const gone = await assign(e.dealId, "cancelled");
    expect((await me.patch(`/api/deals/${e.dealId}/assignments/${gone}`, { status: "signed" })).status).toBe(409);
    expect((await rowsOf(e.dealId))[0].status).toBe("cancelled");
  });

  it("another organization, and a read-only teammate, can neither cancel it nor see its links", async () => {
    const x = await outForSignature();
    for (const [who, code] of [["stranger", 404], ["viewer", 403]] as const) {
      expect((await cancel(x, `${tag}-${who}`)).status, who).toBe(code);
      const links = await as(`${tag}-${who}`).post(`/api/generated-documents/${x.docId}/signing-links`);
      expect(links.status, who).toBe(code);
      expect(links.text).not.toContain("/sign/");
    }
    expect((await rowsOf(x.dealId))[0].status).toBe("sent_for_signature");
    expect((await open(x.links[1].url)).status).toBe(200);
  });

  it("the links shown again are the same links, with the same expiry, and nothing is written", async () => {
    const { db, s, eq } = await tables();
    const x = await outForSignature();
    const before = await docRow(x.docId);
    const again = await me.post(`/api/generated-documents/${x.docId}/signing-links`);
    expect(again.status, again.text).toBe(200);
    expect(again.body.signingLinks).toEqual(x.links);
    expect(await docRow(x.docId)).toEqual(before);

    await db.update(s.generatedDocuments).set({ expiresAt: new Date("2026-01-01T00:00:00Z") }).where(eq(s.generatedDocuments.id, x.docId));
    expect((await me.post(`/api/generated-documents/${x.docId}/signing-links`)).status).toBe(410);
  });
});
