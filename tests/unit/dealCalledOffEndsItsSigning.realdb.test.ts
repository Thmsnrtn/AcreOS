/**
 * A deal that is cancelled or deleted takes its unsigned documents back, against
 * a REAL database: every writer that can call a deal off, and the signer's own
 * link opened afterwards. Deleting a closed deal also takes back the commission
 * its close recorded, unless some of it was paid.
 *
 * SYNTHETIC data only; every run uses its own tagged organization.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("dealCalledOffEndsItsSigning.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, unknown>, _res: unknown, next: () => void) => {
    req.user = { id: OWNER };
    next();
  },
}));

const tag = `dcoe${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const OWNER = `${tag}-owner`;
let app: express.Express;
let orgId = 0;
let ownerMember = 0;

async function tools() {
  const { db } = await import("../../server/db");
  const s = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  const { storage } = await import("../../server/storage");
  return { db, s, eq, storage };
}

async function deal(status = "offer_sent") {
  const { db, s } = await tools();
  const [property] = await db.insert(s.properties).values({
    organizationId: orgId, apn: `${tag}-${Math.random().toString(36).slice(2, 8)}`, county: "Navajo", state: "AZ", sizeAcres: "5", status: "prospect",
  } as never).returning();
  const [row] = await db.insert(s.deals).values({ organizationId: orgId, propertyId: property.id, type: "acquisition", status, offerAmount: "8000" }).returning();
  return row;
}

/** A document out to a seller and a buyer, on `dealId` when given. */
async function outForSignature(dealId: number | null, name = "Purchase offer") {
  const { db, s } = await tools();
  const [doc] = await db.insert(s.generatedDocuments).values({
    organizationId: orgId, dealId, name, type: "purchase_agreement", content: "Price: $8,000.", status: "draft",
  }).returning();
  const sent = await request(app).post(`/api/generated-documents/${doc.id}/request-signature`).send({
    signers: [{ name: "Sue Seller", email: "sue@example.com", role: "seller" }, { name: "Test Org", email: "", role: "buyer" }],
  });
  expect(sent.status, sent.text).toBe(200);
  const links = (sent.body.signingLinks as Array<{ url: string }>).map((l) => l.url);
  return { id: doc.id, links };
}
const parts = (url: string) => {
  const u = new URL(url);
  return { path: `/api/public${u.pathname}`, s: u.searchParams.get("s")!, t: u.searchParams.get("t")! };
};
const open = async (url: string) => {
  const { path, s, t } = parts(url);
  return (await request(app).get(path).query({ s, t })).status;
};
async function sign(url: string, docId: number) {
  const { path, s, t } = parts(url);
  const page = await request(app).get(path).query({ s, t });
  await request(app).post("/api/public/sign/consent").send({
    docId, s, t, consentedHardwareRequirements: true, consentedPaperCopyRight: true, consentedWithdrawalRight: true, consentedContactUpdate: true, consentedScope: true,
  }).expect(200);
  await request(app).post(path).send({ s, t, signatureData: "data:,x", signatureType: "typed", consentGiven: true, viewedContentHash: page.body.document.contentHash }).expect(200);
}
const docStatus = async (id: number) => {
  const { db, s, eq } = await tools();
  return (await db.select({ status: s.generatedDocuments.status }).from(s.generatedDocuments).where(eq(s.generatedDocuments.id, id)))[0].status;
};
const timeline = async (dealId: number) => {
  const { db, s, eq } = await tools();
  return (await db.select({ text: s.activityEvents.description }).from(s.activityEvents).where(eq(s.activityEvents.entityId, dealId)))
    .map((r) => r.text).filter((t) => t.includes("withdrawn from signing"));
};

/** Every way a deal is called off. A new one belongs here. */
const WAYS: Array<[string, "cancelled" | "deleted", (d: { id: number; propertyId: number | null }) => Promise<unknown>]> = [
  ["one deal cancelled", "cancelled", async (d) => (await tools()).storage.updateDeal(d.id, { status: "cancelled" }, undefined, orgId)],
  ["several cancelled at once", "cancelled", async (d) => (await tools()).storage.bulkUpdateDeals(orgId, [d.id], { status: "cancelled" })],
  ["deleted", "deleted", async (d) => (await tools()).storage.bulkDeleteDeals(orgId, [d.id])],
  ["its property deleted", "deleted", async (d) => (await tools()).storage.deleteProperty(d.propertyId!, orgId)],
  ["its property deleted with others", "deleted", async (d) => (await tools()).storage.bulkDeleteProperties(orgId, [d.propertyId!])],
];

describe.runIf(realDbAvailable)("a deal called off ends its signing links — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

  beforeAll(async () => {
    vi.stubEnv("FIELD_ENCRYPTION_KEY", "ab".repeat(32));
    const { db, s } = await tools();
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: OWNER } as never).returning();
    orgId = org.id;
    const [member] = await db.insert(s.teamMembers).values({ organizationId: orgId, userId: OWNER, displayName: "Ann Owner", role: "owner" }).returning();
    ownerMember = member.id;
    app = express();
    app.use(express.json({ limit: "1mb" }));
    (await import("../../server/routes-public-sign")).registerPublicSignRoutes(app);
    (await import("../../server/routes-doc-system")).registerDocSystemRoutes(app);
  });

  afterAll(async () => {
    const { db } = await tools();
    await deleteOrgRows(db, [orgId].filter(Boolean)).catch(() => undefined);
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("another account naming this deal or its property leaves it alone", async () => {
    const { db, s, eq, storage } = await tools();
    const mine = await deal();
    const doc = await outForSignature(mine.id);
    const stranger = orgId + 1_000_000;
    await storage.bulkDeleteDeals(stranger, [mine.id]);
    await storage.deleteProperty(mine.propertyId!, stranger);
    await storage.bulkDeleteProperties(stranger, [mine.propertyId!]);
    const [after] = await db.select({ status: s.deals.status }).from(s.deals).where(eq(s.deals.id, mine.id));
    expect(after.status).toBe("offer_sent");
    expect(await open(doc.links[0])).toBe(200);
  });

  it.each(WAYS)("%s: the seller's link stops, and another deal's link goes on working", async (_way, because, callOff) => {
    const mine = await deal();
    const other = await deal();
    const doc = await outForSignature(mine.id);
    const theirs = await outForSignature(other.id);
    expect(await open(doc.links[0])).toBe(200);
    await callOff(mine);
    for (const l of doc.links) expect(await open(l)).toBe(410);
    expect(await docStatus(doc.id)).toBe("cancelled");
    expect(await timeline(mine.id)).toEqual([`1 document was withdrawn from signing because this deal was ${because}. The signing links no longer work.`]);
    expect(await open(theirs.links[0])).toBe(200);
    expect(await timeline(other.id)).toEqual([]);
  });

  it("what was signed stays: a full signature is untouched, half of one is kept and the other link stops", async () => {
    const d = await deal();
    const whole = await outForSignature(d.id);
    for (const l of whole.links) await sign(l, whole.id);
    const half = await outForSignature(d.id);
    await sign(half.links[1], half.id);
    const { storage } = await tools();
    await storage.updateDeal(d.id, { status: "cancelled" }, undefined, orgId);
    expect([await docStatus(whole.id), await docStatus(half.id)]).toEqual(["signed", "partially_signed"]);
    expect(await open(whole.links[0]), "the signer can still read their copy").toBe(200);
    expect(await open(half.links[0])).toBe(410);
    expect(await storage.getDocumentSignatures(orgId, half.id)).toHaveLength(1);
  });

  it("an assignment's contract is withdrawn though it doesn't name the deal, and the assignment is cancelled with it", async () => {
    const { db, s, eq, storage } = await tools();
    const d = await deal();
    const out = await outForSignature(null, "Assignment");
    const signed = await outForSignature(null, "Earlier assignment");
    for (const l of signed.links) await sign(l, signed.id);
    const rows = await db.insert(s.contractAssignments).values([
      { organizationId: orgId, dealId: d.id, generatedDocumentId: out.id, status: "sent_for_signature", endBuyerName: "B One" },
      { organizationId: orgId, dealId: d.id, generatedDocumentId: signed.id, status: "signed", endBuyerName: "B Two" },
      { organizationId: orgId, dealId: d.id, status: "draft", endBuyerName: "B Three" },
    ]).returning();
    await storage.updateDeal(d.id, { status: "cancelled" }, undefined, orgId);
    expect(await open(out.links[0])).toBe(410);
    const after = await db.select().from(s.contractAssignments).where(eq(s.contractAssignments.dealId, d.id));
    expect(rows.map((r) => after.find((a) => a.id === r.id)!.status)).toEqual(["cancelled", "signed", "draft"]);
  });

  it("a cancel that isn't saved withdraws nothing, and neither does any other stage", async () => {
    const { storage } = await tools();
    const d = await deal();
    const doc = await outForSignature(d.id);
    await expect(storage.updateDeal(d.id, { status: "cancelled" }, new Date(2020, 0, 1), orgId)).rejects.toThrow("changed by someone else");
    expect(await open(doc.links[0])).toBe(200);
    await storage.updateDeal(d.id, { status: "accepted" }, undefined, orgId);
    await storage.bulkUpdateDeals(orgId, [d.id], { status: "in_escrow" });
    expect(await open(doc.links[0])).toBe(200);
  });

  it.each(WAYS.filter(([, because]) => because === "deleted"))("a closed deal %s: the unpaid commission goes, one with a payment stays", async (_way, _because, callOff) => {
    const c = await import("../../server/services/commissionService");
    await c.saveCommissionConfig(orgId, {
      tiers: [{ minDeals: 0, maxDeals: null, ratePercent: 3, label: "Flat" }], trackingPeriod: "annual",
    } as never);
    const recorded = async (year: number) => (await c.getAgentCommissionSummaries(orgId, year)).flatMap((a) => a.records.map((r) => r.dealId));
    const unpaid = await deal("closed");
    const paid = await deal("closed");
    const { dealClosedAt } = await c.recordDealCommission(orgId, ownerMember, unpaid.id, 1_000_000);
    const year = Number(dealClosedAt.toLocaleDateString("en-US", { timeZone: "America/New_York", year: "numeric" }));
    const owed = await c.recordDealCommission(orgId, ownerMember, paid.id, 1_000_000);
    await c.recordCommissionPayment(orgId, owed.id, 100);
    expect(await recorded(year)).toEqual(expect.arrayContaining([unpaid.id, paid.id]));
    await callOff(unpaid);
    await callOff(paid);
    const left = await recorded(year);
    expect([left.includes(unpaid.id), left.includes(paid.id)]).toEqual([false, true]);
  });
});
