/**
 * What a closing did to its parcel is put right when the closing turns out to
 * be something else, through the REAL registered routes and a real database.
 *
 *  - An assignment signed after the deal had closed: the buyer took title, so
 *    the parcel is not the customer's, and no purchase price or date stays on it.
 *  - Undoing a bulk close puts back the parcel's status, price and date.
 *  - Both only where the close itself wrote the value and nobody changed it
 *    since; a parcel really bought is never touched.
 *  - A signing link stops when its document is no longer out for signature,
 *    whatever its expiry says.
 *  - An assignment fee on a cancelled or deleted deal is not on the dashboard.
 *
 * SYNTHETIC data only; every run uses its own tagged organizations.
 */
import http from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

const H = vi.hoisted(() => ({ org: null as { id: number } | null, user: { id: "", email: "" } }));

vi.mock("../../server/utils/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/utils/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { user: H.user }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { organization: H.org, organizationId: H.org?.id }); next(); },
}));
vi.mock("../../server/services/dealLifecycleEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/dealLifecycleEvents")>()),
  recordDealTransitionEvidence: vi.fn(),
}));

useRealDb("closingsTold.realdb.test.ts");
vi.setConfig({ testTimeout: 90_000, hookTimeout: 240_000 });

const tag = `clt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const BOUGHT_ON = new Date("2026-12-01T12:00:00Z");
const HOUR = 3_600_000;

describe.runIf(realDbAvailable)("closings told truthfully (real DB)", () => {
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let org: { id: number };
  let other: { id: number };

  const send = (method: "post" | "patch" | "put", url: string, body: object = {}) =>
    request(app)[method](url).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    const makeOrg = async (slug: string) => {
      const [o] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: `${slug}-owner` } as never).returning();
      await db.insert(s.teamMembers).values({ organizationId: o.id, userId: `${slug}-owner`, role: "owner" } as never);
      return o;
    };
    org = await makeOrg(tag);
    other = await makeOrg(`${tag}x`);
    const { registerRoutes } = await import("../../server/routes");
    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { default: cookieParser } = await import("cookie-parser");
    app = express();
    installBodyParsers(app);
    app.use(cookieParser());
    await registerRoutes(http.createServer(app), app);
  });
  beforeEach(() => { H.org = org; H.user = { id: `${tag}-owner`, email: "owner@example.test" }; });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 1500));
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, [org?.id, other?.id]).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  /** An $80,000 purchase in escrow, closing date past, on a parcel under contract. */
  async function escrow(parcelValues: Record<string, unknown> = {}, dealValues: Record<string, unknown> = {}) {
    const [p] = await db.insert(s.properties).values({
      organizationId: org.id, apn: `${tag}-${Math.random()}`, county: "Navajo", state: "AZ", sizeAcres: "10", status: "under_contract", ...parcelValues,
    } as never).returning();
    return { dealId: await dealOn(p.id, dealValues), propertyId: p.id as number };
  }
  async function dealOn(propertyId: number, values: Record<string, unknown> = {}) {
    const [d] = await db.insert(s.deals).values({
      organizationId: org.id, propertyId, type: "acquisition", status: "in_escrow", acceptedAmount: "80000", closingDate: BOUGHT_ON, ...values,
    } as never).returning();
    return d.id as number;
  }
  async function assign(dealId: number, status = "draft", values: Record<string, unknown> = {}) {
    const [a] = await db.insert(s.contractAssignments).values({
      organizationId: org.id, dealId, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, status, ...values,
    } as never).returning();
    return a.id as number;
  }
  const parcel = async (id: number) => {
    const [p] = await db.select().from(s.properties).where(eq(s.properties.id, id));
    return { status: p.status, price: p.purchasePrice === null ? null : Number(p.purchasePrice), date: p.purchaseDate?.toISOString() ?? null };
  };
  const setParcel = (id: number, values: Record<string, unknown>) => db.update(s.properties).set(values as never).where(eq(s.properties.id, id));
  const listingOn = async (propertyId: number) => (await db.insert(s.propertyListings).values({
    organizationId: org.id, propertyId, title: "Lot", askingPrice: "95000", status: "active",
  } as never).returning())[0].id;
  const listingStatus = async (id: number) => (await db.select().from(s.propertyListings).where(eq(s.propertyListings.id, id)))[0].status;
  const dealStatus = async (id: number) => (await db.select().from(s.deals).where(eq(s.deals.id, id)))[0].status;
  const BOUGHT = { status: "owned", price: 80000, date: BOUGHT_ON.toISOString() };
  const NOT_HELD = { status: "prospect", price: null, date: null };

  const close = (dealId: number) => send("put", `/api/deals/${dealId}`, { status: "closed" }).expect(200);
  const bulkClose = async (ids: number[]) => {
    const res = await send("post", "/api/deals/bulk-stage-update", { ids, newStage: "closed", confirmed: true });
    expect(res.status, res.text).toBe(200);
  };
  const undo = async (ids: number[]) => {
    const res = await send("post", "/api/deals/bulk-stage-undo", { previousStates: ids.map((id) => ({ id, previousStage: "in_escrow" })) });
    expect(res.status, res.text).toBe(200);
  };
  const markSigned = (dealId: number, id: number) => send("patch", `/api/deals/${dealId}/assignments/${id}`, { status: "signed" }).expect(200);
  const doubleClose = (propertyId: number, values: Record<string, unknown> = {}) => db.insert(s.doubleCloseDeals).values({
    organizationId: org.id, propertyId, aSellerName: "Ann", aSidePurchasePriceCents: 8_000_000, status: "a_side_closed", ...values,
  } as never);

  // ── signing ───────────────────────────────────────────────────────────────
  const paramsOf = (url: string) => { const u = new URL(url); return { path: `/api/public${u.pathname}`, s: u.searchParams.get("s")!, t: u.searchParams.get("t")! }; };
  const open = (url: string) => { const l = paramsOf(url); return request(app).get(l.path).query({ s: l.s, t: l.t }); };
  const consent = (url: string, docId: number) => send("post", "/api/public/sign/consent", {
    docId, s: paramsOf(url).s, t: paramsOf(url).t,
    consentedHardwareRequirements: true, consentedPaperCopyRight: true, consentedWithdrawalRight: true, consentedContactUpdate: true, consentedScope: true,
  });
  const submit = (url: string, viewedContentHash: string) => {
    const l = paramsOf(url);
    return send("post", l.path, { s: l.s, t: l.t, signatureData: "data:,x", signatureType: "typed", consentGiven: true, viewedContentHash });
  };
  async function outForSignature(values: Record<string, unknown> = {}) {
    const [doc] = await db.insert(s.generatedDocuments).values({
      organizationId: org.id, name: "Assignment of contract", type: "assignment_of_contract", content: "Assignor assigns the contract to Assignee.", status: "draft", ...values,
    } as never).returning();
    return doc.id as number;
  }
  async function linksOf(docId: number) {
    const sent = await send("post", `/api/generated-documents/${docId}/request-signature`, {
      signers: [{ name: "Test Org", email: "", role: "assignor" }, { name: "Cash Buyer LLC", email: "buyer@example.com", role: "assignee" }],
    });
    expect(sent.status, sent.text).toBe(200);
    return (sent.body.signingLinks as Array<{ url: string }>).map((l) => l.url);
  }
  const signaturesOn = async (docId: number) => (await db.select().from(s.signatures).where(eq(s.signatures.documentId, docId))).length;
  const consentsOn = async (docId: number) => (await db.select().from(s.signingConsentAudit).where(eq(s.signingConsentAudit.documentId, docId))).length;
  const setDoc = (docId: number, values: Record<string, unknown>) => db.update(s.generatedDocuments).set(values as never).where(eq(s.generatedDocuments.id, docId));

  describe("the assignment is signed after the deal closed", () => {
    it("by both parties on the signing pages: the parcel stops being owned, its price and date go blank and its listing comes down", async () => {
      const d = await escrow();
      const docId = await outForSignature({ dealId: d.dealId });
      await assign(d.dealId, "doc_generated", { generatedDocumentId: docId });
      const links = await linksOf(docId);
      await close(d.dealId);
      expect(await parcel(d.propertyId)).toEqual(BOUGHT);
      const listing = await listingOn(d.propertyId);

      const hash = (await open(links[0])).body.document.contentHash;
      for (const link of links) await consent(link, docId).expect(200);
      expect((await submit(links[0], hash)).status).toBe(200);
      expect(await parcel(d.propertyId), "one signature is not an assignment").toEqual(BOUGHT);
      const last = await submit(links[1], hash);
      expect(last.body).toMatchObject({ success: true, allSigned: true });

      expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
      expect(await listingStatus(listing)).toBe("withdrawn");
      expect(await dealStatus(d.dealId)).toBe("closed");
    });

    it.each([["one deal", close], ["a bulk close", (id: number) => bulkClose([id])]])("marked signed on the deal page after %s: the same", async (_n, how) => {
      const d = await escrow();
      const id = await assign(d.dealId, "sent_for_signature");
      await how(d.dealId);
      expect(await parcel(d.propertyId)).toEqual(BOUGHT);
      await markSigned(d.dealId, id);
      expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
      // Editing the closed deal's price or date afterwards does not make it a purchase again.
      await send("put", `/api/deals/${d.dealId}`, { acceptedAmount: "81000" }).expect(200);
      expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
    });

    it("a price added to the deal after the close, and so filled later, is taken back too", async () => {
      const d = await escrow({}, { acceptedAmount: null });
      const id = await assign(d.dealId);
      await close(d.dealId);
      await send("put", `/api/deals/${d.dealId}`, { acceptedAmount: "79000" }).expect(200);
      expect((await parcel(d.propertyId)).price).toBe(79000);
      await markSigned(d.dealId, id);
      expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
    });

    it("a parcel marked listed before the close goes back too, as it does when the assignment comes first", async () => {
      const d = await escrow({ status: "listed" });
      const id = await assign(d.dealId);
      await close(d.dealId);
      expect(await parcel(d.propertyId)).toEqual({ ...BOUGHT, status: "listed" });
      await markSigned(d.dealId, id);
      expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
    });

    it("what somebody changed since the close is kept, field by field", async () => {
      const edited = await escrow();
      const e = await assign(edited.dealId);
      await close(edited.dealId);
      await setParcel(edited.propertyId, { purchasePrice: "82500" });
      await markSigned(edited.dealId, e);
      expect(await parcel(edited.propertyId)).toEqual({ status: "prospect", price: 82500, date: null });

      const sold = await escrow();
      const so = await assign(sold.dealId);
      await close(sold.dealId);
      await setParcel(sold.propertyId, { status: "sold" });
      await markSigned(sold.dealId, so);
      expect((await parcel(sold.propertyId)).status).toBe("sold");

      // Listed after the close: somebody decided that, and it is theirs to undo.
      const listed = await escrow();
      const li = await assign(listed.dealId);
      await close(listed.dealId);
      await setParcel(listed.propertyId, { status: "listed" });
      await markSigned(listed.dealId, li);
      expect((await parcel(listed.propertyId)).status).toBe("listed");
    });

    it("a price and date that were there before the close stay", async () => {
      const d = await escrow({ purchasePrice: "80000", purchaseDate: BOUGHT_ON });
      const id = await assign(d.dealId);
      await close(d.dealId);
      await markSigned(d.dealId, id);
      expect(await parcel(d.propertyId)).toEqual({ ...BOUGHT, status: "prospect" });
    });

    it("land the customer really bought is not touched", async () => {
      // Owned before this deal closed.
      const owned = await escrow({ status: "owned" });
      const a = await assign(owned.dealId);
      await close(owned.dealId);
      await markSigned(owned.dealId, a);
      expect((await parcel(owned.propertyId)).status).toBe("owned");

      // A double close, recorded before or after the assignment was written up.
      for (const when of [-HOUR / 3600, HOUR]) {
        const d = await escrow();
        await close(d.dealId);
        await doubleClose(d.propertyId, when < 0 ? {} : { updatedAt: new Date(Date.now() + when) });
        const id = await assign(d.dealId);
        await markSigned(d.dealId, id);
        expect(await parcel(d.propertyId), `double close ${when}`).toEqual(BOUGHT);
      }

      // Another closed deal of the same customer bought the same parcel.
      const twice = await escrow();
      const first = await assign(twice.dealId);
      await close(twice.dealId);
      await close(await dealOn(twice.propertyId));
      await markSigned(twice.dealId, first);
      expect(await parcel(twice.propertyId)).toEqual(BOUGHT);
    });

    it("an old double close, a planned one, and another assigned deal are not a purchase", async () => {
      const d = await escrow();
      const id = await assign(d.dealId);
      const second = await dealOn(d.propertyId);
      await assign(second, "signed");
      await close(d.dealId);
      await close(second);
      await doubleClose(d.propertyId, { status: "both_closed", updatedAt: new Date("2020-01-01T00:00:00Z") });
      await doubleClose(d.propertyId, { status: "planned" });
      await markSigned(d.dealId, id);
      expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
    });

    it("a deal that was reopened, and one whose assignment is not signed, are left alone", async () => {
      const reopened = await escrow({ status: "listed" });
      const id = await assign(reopened.dealId);
      await bulkClose([reopened.dealId]);
      await undo([reopened.dealId]);
      await markSigned(reopened.dealId, id);
      expect((await parcel(reopened.propertyId)).status).toBe("listed");

      const unsigned = await escrow();
      await assign(unsigned.dealId, "sent_for_signature");
      await close(unsigned.dealId);
      const { settleParcelAfterAssignment } = await import("../../server/storage/parcelAtClose");
      await settleParcelAfterAssignment(org.id, unsigned.dealId);
      expect(await parcel(unsigned.propertyId)).toEqual(BOUGHT);
    });

    it("an open deal's parcel, and a parcel with no record of the close, stay as they are", async () => {
      const openDeal = await escrow();
      await markSigned(openDeal.dealId, await assign(openDeal.dealId));
      expect((await parcel(openDeal.propertyId)).status).toBe("under_contract");

      const old = await escrow({ status: "owned" }, { status: "closed" });
      await markSigned(old.dealId, await assign(old.dealId));
      expect((await parcel(old.propertyId)).status).toBe("owned");
    });
  });

  describe("undoing a bulk close", () => {
    it.each(["prospect", "due_diligence", "offer_sent", "under_contract", "available"])("a parcel that was %s goes back to it, with the price and date blank again", async (status) => {
      const d = await escrow({ status });
      await bulkClose([d.dealId]);
      expect(await parcel(d.propertyId)).toEqual(BOUGHT);
      await undo([d.dealId]);
      expect(await dealStatus(d.dealId)).toBe("in_escrow");
      expect(await parcel(d.propertyId)).toEqual({ status, price: null, date: null });
    });

    it("an assigned contract's parcel goes back from prospect to under contract", async () => {
      const d = await escrow();
      await assign(d.dealId, "signed");
      await bulkClose([d.dealId]);
      expect(await parcel(d.propertyId)).toEqual(NOT_HELD);
      await undo([d.dealId]);
      expect((await parcel(d.propertyId)).status).toBe("under_contract");
    });

    it("signed after the bulk close, then undone: back to under contract, not to owned", async () => {
      const d = await escrow();
      const id = await assign(d.dealId);
      await bulkClose([d.dealId]);
      await markSigned(d.dealId, id);
      await undo([d.dealId]);
      expect(await parcel(d.propertyId)).toEqual({ status: "under_contract", price: null, date: null });
    });

    it("only what the close wrote and nobody changed: the rest of the move is still undone", async () => {
      const kept = await escrow({ purchasePrice: "61000" });
      const edited = await escrow();
      const already = await escrow({ status: "owned" });
      const plain = await escrow();
      const ids = [kept, edited, already, plain].map((d) => d.dealId);
      await bulkClose(ids);
      await setParcel(edited.propertyId, { status: "listed", purchaseDate: new Date("2026-12-02T00:00:00Z") });
      await undo(ids);
      expect(await parcel(kept.propertyId)).toEqual({ status: "under_contract", price: 61000, date: null });
      expect(await parcel(edited.propertyId)).toEqual({ status: "listed", price: null, date: "2026-12-02T00:00:00.000Z" });
      expect(await parcel(already.propertyId)).toEqual({ status: "owned", price: null, date: null });
      expect(await parcel(plain.propertyId)).toEqual({ status: "under_contract", price: null, date: null });
    });

    it("a parcel another closed deal bought stays bought", async () => {
      const d = await escrow();
      const second = await dealOn(d.propertyId);
      await bulkClose([d.dealId]);
      await close(second);
      await undo([d.dealId]);
      expect(await parcel(d.propertyId)).toEqual(BOUGHT);
    });

    it("closed, undone, bought by hand, closed and undone again: the second undo does not reach back to the first close", async () => {
      const d = await escrow();
      await bulkClose([d.dealId]);
      await undo([d.dealId]);
      await setParcel(d.propertyId, { status: "owned", purchasePrice: "80000" });
      // Coming back to escrow gave the deal its closing checklist, which would hold the next close.
      await db.delete(s.dealChecklists).where(eq(s.dealChecklists.dealId, d.dealId));
      await bulkClose([d.dealId]);
      await undo([d.dealId]);
      expect(await parcel(d.propertyId)).toEqual({ status: "owned", price: 80000, date: null });
    });

    // 2026-12-30: a sale now marks its property sold (saleMarksPropertySold.realdb.test.ts); undone, it is as it was.
    it("a move that was not a close leaves the parcel alone, and a sale undone leaves it as it was", async () => {
      const early = await escrow({}, { status: "accepted" });
      await send("post", "/api/deals/bulk-stage-update", { ids: [early.dealId], newStage: "in_escrow", confirmed: true });
      const sale = await escrow({ status: "listed" }, { type: "disposition" });
      await bulkClose([sale.dealId]);
      await undo([sale.dealId]);
      expect((await parcel(sale.propertyId)).status).toBe("listed");
      expect((await parcel(early.propertyId)).status).toBe("under_contract");
    });

    it("the record is the organization's own, says which deal wrote it, and keeps the chain whole", async () => {
      const d = await escrow();
      await bulkClose([d.dealId]);
      await undo([d.dealId]);
      const rows = await db.select().from(s.auditLog)
        .where(and(eq(s.auditLog.organizationId, org.id), eq(s.auditLog.entityType, "property"), eq(s.auditLog.entityId, d.propertyId)))
        .orderBy(asc(s.auditLog.id));
      expect(rows.map((r) => [r.metadata, r.changes?.before?.status, r.changes?.after?.status])).toEqual([
        [{ settledByDeal: d.dealId, event: "closed" }, "under_contract", "owned"],
        [{ settledByDeal: d.dealId, event: "filled" }, undefined, undefined],
        [{ settledByDeal: d.dealId, event: "undone" }, "owned", "under_contract"],
      ]);
      expect(rows.every((r) => r.rowHash && r.prevHash)).toBe(true);
    });
  });

  describe("a signing link whose document is no longer out", () => {
    const future = () => new Date(Date.now() + 30 * 24 * HOUR);

    it.each(["cancelled", "draft", "archived"])("filed as %s with its expiry still ahead: not shown, no consent and no signature recorded", async (status) => {
      const docId = await outForSignature();
      const [link] = await linksOf(docId);
      const hash = (await open(link)).body.document.contentHash;
      await consent(link, docId).expect(200);
      await setDoc(docId, { status, expiresAt: future() });

      const page = await open(link);
      expect(page.status).toBe(410);
      expect(page.body.message).toBe("The sender withdrew this document, so it can't be signed.");
      expect(page.text).not.toContain("Assignor assigns");
      expect((await consent(link, docId)).status).toBe(410);
      expect((await submit(link, hash)).status).toBe(410);
      expect([await consentsOn(docId), await signaturesOn(docId)]).toEqual([1, 0]);
    });

    it("the sender's own signature on a cancelled document is refused too, and does not put it back out", async () => {
      const docId = await outForSignature();
      await setDoc(docId, { status: "cancelled", signers: [{ id: "a", name: "Owner", email: H.user.email, role: "seller", order: 1 }] });
      const res = await send("post", "/api/signatures", { documentId: docId, signerName: "Owner", signerEmail: H.user.email, signatureData: "data:,x" });
      expect(res.status, res.text).toBe(409);
      expect(await signaturesOn(docId)).toBe(0);
      expect((await db.select().from(s.generatedDocuments).where(eq(s.generatedDocuments.id, docId)))[0].status).toBe("cancelled");
    });

    it("one still out is signed as before, and a signer can read the signed copy, filed away or not", async () => {
      const docId = await outForSignature();
      const links = await linksOf(docId);
      const hash = (await open(links[0])).body.document.contentHash;
      for (const link of links) {
        await consent(link, docId).expect(200);
        expect((await submit(link, hash)).status).toBe(200);
      }
      expect((await open(links[0])).body).toMatchObject({ document: { status: "signed" }, signersCompleted: 2 });
      await send("put", `/api/generated-documents/${docId}`, { status: "archived" }).expect(200);
      expect((await open(links[0])).status).toBe(200);
      expect((await submit(links[0], hash)).status).toBe(409);
    });

    it("an expired one still says it expired", async () => {
      const docId = await outForSignature();
      const [link] = await linksOf(docId);
      await setDoc(docId, { expiresAt: new Date(Date.now() - HOUR) });
      expect((await open(link)).body.message).toBe("This signing link has expired");
    });
  });

  it("the wholesaler dashboard counts signed fees on open and closed deals, not on cancelled, deleted or another account's", async () => {
    H.org = other;
    H.user = { id: `${tag}x-owner`, email: "x@example.test" };
    const add = async (status: string, organizationId = other.id) => {
      const [p] = await db.insert(s.properties).values({ organizationId, apn: `${tag}-${Math.random()}`, county: "Navajo", state: "AZ", sizeAcres: "10" } as never).returning();
      const [d] = await db.insert(s.deals).values({ organizationId, propertyId: p.id, type: "acquisition", status } as never).returning();
      await assign(d.id, "signed", { organizationId: other.id });
    };
    await add("cancelled");
    const dead = await request(app).get("/api/wholesaler/dashboard").expect(200);
    expect(dead.body).toMatchObject({ assignmentFeesCents: null, avgAssignmentFeeCents: null, signedAssignmentCount: 0, assignmentFeeSource: "none" });
    for (const status of ["deleted", "in_escrow", "closed"]) await add(status);
    await add("closed", org.id);
    const res = await request(app).get("/api/wholesaler/dashboard").expect(200);
    expect(res.body).toMatchObject({ assignmentFeesCents: 2_000_000, avgAssignmentFeeCents: 1_000_000, signedAssignmentCount: 2, assignmentFeeSource: "assignments" });
  });
});
