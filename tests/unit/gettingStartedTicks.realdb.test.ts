/**
 * Getting started notices the work (2027-01-02). Real routes, real database.
 *
 * A note buyer's import, payment and note purchase, and a tax investor's list
 * import and certificate, left their steps open: the status route counted
 * leads, deals and one payment table, and those jobs write none of them.
 *
 * For each of the five main business types this takes the steps the checklist
 * really shows, does each one, and watches that step and no later one tick. A
 * step nobody wrote the work for fails. The same account with only the sample
 * book, an account beside it, and deleted records tick nothing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("gettingStartedTicks.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0, ownerId: "" } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<object>()),
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: h.org.ownerId }; next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (orig) => ({
  ...(await orig<object>()),
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: number }, _res: unknown, next: () => void) => {
    req.organization = h.org;
    req.organizationId = h.org.id;
    next();
  },
}));
const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();
vi.mock("../../server/middleware/roleGuard", async (orig) => ({ ...(await orig<object>()), requireRole: pass }));
vi.mock("../../server/middleware/roleScope", async (orig) => ({ ...(await orig<object>()), requireScope: pass }));
// Nothing leaves the building and nothing runs on after the test.
vi.mock("../../server/services/workflow-engine", async (orig) => ({
  ...(await orig<object>()), emitLeadEvent: vi.fn(), emitPropertyEvent: vi.fn(), emitDealEvent: vi.fn(), emitPaymentEvent: vi.fn(), emitParcelEvent: vi.fn(),
}));
vi.mock("../../server/services/activation", async (orig) => ({ ...(await orig<object>()), recordActivationEventAsync: vi.fn() }));
vi.mock("../../server/services/webhookDispatcher", async (orig) => ({ ...(await orig<object>()), webhookLeadCreated: async () => ({}) }));
vi.mock("../../server/services/teamWebhookDispatcher", async (orig) => ({ ...(await orig<object>()), dispatchTeamEvent: async () => ({}) }));

import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { acquiredNotes, auditLog, campaigns, deals, leads, noteAcquisitions, notes, organizations, payments, properties, taxCertificates, teamMembers } from "@shared/schema";
import type { BusinessTypeId } from "@shared/business-types";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { ONBOARDING_CHECKLIST_DATA } from "../../client/src/data/onboarding-checklist-data";
import { CHECKLIST_SIGNALS, computeChecklistProgress, getChecklistItems, isItemComplete, type ChecklistStatus } from "../../client/src/lib/onboarding-checklist";

const FIVE: BusinessTypeId[] = ["note_investor", "tax_lien_deed", "residential_wholesaler", "buy_and_hold", "land_flipper"];
const tag = `gst-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const made: number[] = [];
const owners = new Map<number, string>();
/** The account's own owner is signed in. */
const as = (orgId: number) => { h.org = { id: orgId, ownerId: owners.get(orgId)! }; };
let db: typeof import("../../server/db").db;
let app: express.Express;
let seq = 0;

async function newOrg(name: string): Promise<number> {
  const slug = `${tag}-${name}-${++seq}`;
  const [o] = await db.insert(organizations).values({ name: slug, slug, ownerId: `${slug}-o`, subscriptionStatus: "active", subscriptionTier: "pro" } as never).returning();
  made.push(o.id);
  owners.set(o.id, `${slug}-o`);
  await db.insert(teamMembers).values({ organizationId: o.id, userId: `${slug}-o`, role: "owner", isActive: true } as never);
  return o.id;
}
async function status(orgId: number): Promise<ChecklistStatus> {
  as(orgId);
  const res = await request(app).get("/api/onboarding/checklist-status");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ChecklistStatus;
}
const ticked = (s: ChecklistStatus) => CHECKLIST_SIGNALS.filter((k) => s[k]);
async function send(orgId: number, path: string, body: object, want: number): Promise<Record<string, any>> {
  as(orgId);
  const res = await request(app).post(path).send(body);
  expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(want);
  return res.body;
}

const addProperty = async (orgId: number, over: object = {}) =>
  (await db.insert(properties).values({ organizationId: orgId, apn: `${tag}-${++seq}`, county: "Travis", state: "TX", sizeAcres: "5", ...over } as never).returning())[0];
const addAcquiredNote = (orgId: number) =>
  send(orgId, "/api/notes/acquired", {
    noteNumber: `${tag}-${++seq}`, payerName: "Test Payer", originalPrincipalCents: 7_000_000, currentBalanceCents: 6_000_000,
    interestRateBps: 900, termMonths: 120, paymentAmountCents: 81_250, paymentDueDay: 1, originationDate: "2026-01-15",
    acquisitionDate: "2026-01-20", firstPaymentDate: "2026-03-01", maturityDate: "2036-02-01", acquisitionPriceCents: 5_000_000,
  }, 201);

/** The customer doing each step, keyed by the step's id. */
const DO: Record<string, (orgId: number, type: BusinessTypeId) => Promise<unknown>> = {
  noteImport: addAcquiredNote,
  notePayment: async (orgId) => {
    const [note] = await db.select({ id: acquiredNotes.id }).from(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId));
    await send(orgId, `/api/notes/${note.id}/payments`, { paymentType: "regular", amountCents: 81_250, paymentDate: "2026-03-01" }, 201);
  },
  noteBuy: (orgId) => send(orgId, "/api/note-acquisitions", { payerName: "A Seller's Payer" }, 201),
  certificate: (orgId) =>
    send(orgId, "/api/tax-certificates", { state: "GA", county: "SYNTHETIC", apn: `${tag}-${++seq}`, saleType: "redeemable_deed", saleDate: "2026-12-01", purchaseAmountCents: 500_000 }, 201),
  import: (orgId, type) =>
    type === "tax_lien_deed"
      ? send(orgId, "/api/leads/import/tax-delinquent", { mappedData: [{ parcel_id: `${tag}-${++seq}`, owner_name: "RUIZ ANA", county: "Travis", state: "TX", taxes_owed: "1200" }], columnMapping: {} }, 200)
      : send(orgId, "/api/leads/csv-import", { rows: [{ ownerName: "RUIZ ANA", address: "1 Elm St", apn: `${tag}-${++seq}`, county: "Travis", state: "TX" }] }, 200),
  propertyLookup: (orgId) => addProperty(orgId),
  lead: (orgId) =>
    db.insert(leads).values({ organizationId: orgId, type: "seller", firstName: "Ana", lastName: "Ruiz", status: "new", source: "manual", apn: `${tag}-${++seq}`, county: "Travis", state: "TX", propertyState: "TX", acreage: "5" } as never),
  campaign: (orgId) => db.insert(campaigns).values({ organizationId: orgId, name: `${tag} mailer`, type: "direct_mail", status: "scheduled" } as never),
  deal: async (orgId, type) => {
    if (type !== "residential_wholesaler") {
      const p = await addProperty(orgId);
      return db.insert(deals).values({ organizationId: orgId, propertyId: p.id, type: "acquisition", status: "negotiating" } as never);
    }
    // The wholesaler's step opens their leads: a lead becomes the deal.
    const [lead] = await db.select({ id: leads.id }).from(leads).where(eq(leads.organizationId, orgId));
    return send(orgId, `/api/leads/${lead.id}/convert-to-deal`, {}, 200);
  },
};

describe.runIf(realDbAvailable)("getting started ticks when the work is done (real database)", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: h.org, organizationId: h.org.id, user: { id: h.org.ownerId } });
      next();
    });
    app.use("/api/onboarding", (await import("../../server/routes-onboarding")).default);
    (await import("../../server/routes-notes")).registerNoteRoutes(app);
    (await import("../../server/routes-note-acquisitions")).registerNoteAcquisitionRoutes(app);
    (await import("../../server/routes-tax-certificates")).registerTaxCertificateRoutes(app);
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
  });
  afterAll(async () => {
    // audit_log is hash-chained and stays, and so does the empty shell of its organization.
    const kept = new Set((await db.select({ id: auditLog.organizationId }).from(auditLog).where(inArray(auditLog.organizationId, made))).map((r) => r.id));
    await deleteOrgRows(db as never, made.filter((id) => !kept.has(id)));
    for (const id of kept) await deleteOrgRows(db as never, [id!]).catch(() => undefined);
  });

  it.each(FIVE)("%s: each step ticks when it is done, and only then", async (type) => {
    const mine = await newOrg(type);
    const beside = await newOrg(`${type}-beside`);
    const steps = getChecklistItems(ONBOARDING_CHECKLIST_DATA, type, { includeConnectServices: false });
    expect(steps.length).toBeGreaterThanOrEqual(3);
    expect(ticked(await status(mine))).toEqual([]);

    for (const [i, step] of steps.entries()) {
      expect(DO[step.id], `no work written for ${type}/${step.id}`).toBeTypeOf("function");
      await DO[step.id](mine, type);
      const now = await status(mine);
      expect(steps.map((s) => isItemComplete(s, now)), `after "${step.title}"`).toEqual(steps.map((_, j) => j <= i));
    }
    expect(computeChecklistProgress(steps, await status(mine)).allComplete).toBe(true);
    expect(ticked(await status(beside)), "another account's work").toEqual([]);
  });

  it.each(FIVE)("%s: the sample book ticks nothing", async (type) => {
    const org = await newOrg(`${type}-sample`);
    const { seedSampleDataForOrg } = await import("../../server/services/onboarding/sampleSeeder");
    await seedSampleDataForOrg(String(org), type);
    const seeded = await db.select({ id: leads.id }).from(leads).where(eq(leads.organizationId, org));
    expect(seeded.length, "the sample book is there").toBeGreaterThan(0);
    if (type === "tax_lien_deed") {
      expect((await db.select({ id: taxCertificates.id }).from(taxCertificates).where(eq(taxCertificates.organizationId, org))).length).toBeGreaterThan(0);
    }
    if (type === "note_investor") {
      const sample = await db.select({ id: notes.id }).from(notes).where(eq(notes.organizationId, org));
      expect(sample.length).toBeGreaterThan(0);
    }
    expect(ticked(await status(org))).toEqual([]);
  });

  it("a deleted record does not count, and the same record does while it is kept", async () => {
    const org = await newOrg("deleted");
    const gone = new Date("2026-12-01T00:00:00Z");
    const when = new Date("2026-01-15T00:00:00Z");
    const parcel = await addProperty(org, { status: "deleted" });
    const [deal] = await db.insert(deals).values({ organizationId: org, propertyId: parcel.id, type: "acquisition", status: "deleted" } as never).returning();
    const [lead] = await db.insert(leads).values({ organizationId: org, type: "seller", firstName: "A", lastName: "B", status: "new", source: "tax_delinquent", deletedAt: gone } as never).returning();
    const [note] = await db.insert(notes).values({
      organizationId: org, originalPrincipal: "10000", currentBalance: "9800", interestRate: "8", termMonths: 60, monthlyPayment: "202.76",
      startDate: when, firstPaymentDate: when, atrExemptionCode: "business_purpose", deletedAt: gone,
    } as never).returning();
    await db.insert(payments).values({ organizationId: org, noteId: note.id, amount: "202.76", principalAmount: "136.09", interestAmount: "66.67", paymentDate: when, dueDate: when } as never);
    expect(ticked(await status(org))).toEqual([]);

    // A loan the lender wrote and a payment on it tick the note steps too.
    await db.update(notes).set({ deletedAt: null }).where(eq(notes.id, note.id));
    expect(ticked(await status(org))).toEqual(["hasNotePayment", "hasNote"]);
    await db.update(leads).set({ deletedAt: null }).where(eq(leads.id, lead.id));
    expect(ticked(await status(org))).toEqual(["hasLead", "hasImport", "hasNotePayment", "hasNote"]);
    await db.update(properties).set({ status: "prospect" }).where(eq(properties.id, parcel.id));
    await db.update(deals).set({ status: "negotiating" }).where(eq(deals.id, deal.id));
    expect(ticked(await status(org))).toEqual(["hasLead", "hasImport", "hasDeal", "hasNotePayment", "hasPropertyLookup", "hasNote", "hasNoteDeal"]);
  });

  it("removing the note purchase unticks its step", async () => {
    const org = await newOrg("unbuy");
    await DO.noteBuy(org, "note_investor");
    expect(ticked(await status(org))).toEqual(["hasNoteDeal"]);
    await db.delete(noteAcquisitions).where(eq(noteAcquisitions.organizationId, org));
    expect(ticked(await status(org))).toEqual([]);
  });
});
