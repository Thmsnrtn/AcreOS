/**
 * A deal carries its price — against a real database, through the real writers.
 *
 *  - Every screen moved a deal's stage alone, so deals closed with no agreed
 *    price and the bought property never learned what it cost. The repository
 *    now writes each deal's price and closing date with its move, and fills the
 *    property's purchase price and date from a closed acquisition ONLY where
 *    they are blank.
 *  - The Deals header summed deleted deals, and counted a close with no price as
 *    $0 without saying so.
 *  - Pax's update_deal answered "updated successfully" for a deal that is not
 *    there, and replaced the customer's notes.
 *  - An inbound email or text pulled a lead back to "responded" from stages the
 *    lifecycle does not allow that from.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));
// What a close records elsewhere is dealCloseRecordedOnEveryPath's subject; here
// it would only race this file's cleanup.
vi.mock("../../server/services/dealLifecycleEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/dealLifecycleEvents")>()),
  recordDealTransitionEvidence: vi.fn(),
}));
vi.mock("../../server/websocket", () => ({ wsServer: { broadcastToOrg: vi.fn() } }));

useRealDb("dealsCarryTheirPrice");
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const tag = `dcp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const DAY = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe.runIf(realDbAvailable)("deals carry their price (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let storage: typeof import("../../server/storage").storage;
  let schema: typeof import("@shared/schema");
  let orgId = 0;
  let otherOrgId = 0;

  const newProperty = async (values: Record<string, unknown> = {}, org = orgId) =>
    (await db.insert(schema.properties).values({
      organizationId: org, apn: `${tag}-${Math.random().toString(36).slice(2, 9)}`, county: "Llano", state: "TX", sizeAcres: "10", status: "prospect", ...values,
    } as never).returning())[0];
  const newDeal = async (values: Record<string, unknown> = {}, property: Record<string, unknown> = {}, org = orgId) => {
    const p = await newProperty(property, org);
    const [d] = await db.insert(schema.deals).values({ organizationId: org, propertyId: p.id, type: "acquisition", status: "in_escrow", ...values } as never).returning();
    return { id: d.id, propertyId: p.id };
  };
  const propertyOf = async (id: number) => (await db.select().from(schema.properties).where(eq(schema.properties.id, id)))[0];
  const dealOf = async (id: number) => (await db.select().from(schema.deals).where(eq(schema.deals.id, id)))[0];

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    schema = await import("@shared/schema");
    const org = async (slug: string) =>
      (await db.insert(schema.organizations).values({ name: slug, slug, ownerId: `${slug}-owner` } as never).returning())[0].id;
    orgId = await org(tag);
    otherOrgId = await org(`${tag}x`);
  });

  afterAll(async () => {
    for (const id of [orgId, otherOrgId].filter(Boolean)) {
      await db.execute(sql`DELETE FROM deal_checklists WHERE deal_id IN (SELECT id FROM deals WHERE organization_id = ${id})`);
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM messages WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM conversations WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM lead_emails WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM inbox_messages WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM leads WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${id}`);
      // audit_log is hash-chained and cannot be deleted, so an org that wrote one stays as an empty shell.
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id} AND NOT EXISTS (SELECT 1 FROM audit_log WHERE organization_id = ${id})`);
    }
  });

  describe("the property learns what it cost", () => {
    it("closing an acquisition fills a blank purchase price and date from the deal", async () => {
      const deal = await newDeal({ offerAmount: "15000" });
      await storage.updateDeal(deal.id, { status: "closed", acceptedAmount: "12500.50", closingDate: DAY("2026-11-03") }, undefined, orgId);
      const p = await propertyOf(deal.propertyId);
      expect(Number(p.purchasePrice)).toBe(12500.5);
      expect(p.purchaseDate?.toISOString()).toBe("2026-11-03T00:00:00.000Z");
      expect(p.status).toBe("owned");
    });

    it("a price or date already on the property is never overwritten — each is judged on its own", async () => {
      const priced = await newDeal({}, { purchasePrice: "9000" });
      const dated = await newDeal({}, { purchaseDate: DAY("2024-05-01") });
      for (const d of [priced, dated]) {
        await storage.updateDeal(d.id, { status: "closed", acceptedAmount: "12500", closingDate: DAY("2026-11-03") }, undefined, orgId);
      }
      const a = await propertyOf(priced.propertyId);
      expect([Number(a.purchasePrice), a.purchaseDate?.toISOString().slice(0, 10)]).toEqual([9000, "2026-11-03"]);
      const b = await propertyOf(dated.propertyId);
      expect([Number(b.purchasePrice), b.purchaseDate?.toISOString().slice(0, 10)]).toEqual([12500, "2024-05-01"]);
    });

    it("the offer is not the price, a sale is not a purchase, and a date still ahead is not one either", async () => {
      const noPrice = await newDeal({ offerAmount: "15000" });
      await storage.updateDeal(noPrice.id, { status: "closed" }, undefined, orgId);
      expect((await propertyOf(noPrice.propertyId)).purchasePrice).toBeNull();

      const sale = await newDeal({ type: "disposition" }, { status: "listed" });
      await storage.updateDeal(sale.id, { status: "closed", acceptedAmount: "40000", closingDate: DAY("2026-11-03") }, undefined, orgId);
      const sold = await propertyOf(sale.propertyId);
      expect([sold.purchasePrice, sold.purchaseDate]).toEqual([null, null]);

      const planned = await newDeal();
      await storage.updateDeal(planned.id, { status: "closed", acceptedAmount: "1000", closingDate: DAY("2099-01-01") }, undefined, orgId);
      expect((await propertyOf(planned.propertyId)).purchaseDate).toBeNull();
    });

    it("a price added after the close still reaches the blank property", async () => {
      const deal = await newDeal();
      await storage.updateDeal(deal.id, { status: "closed" }, undefined, orgId);
      await storage.updateDeal(deal.id, { acceptedAmount: "7700", closingDate: DAY("2026-10-09") }, undefined, orgId);
      const p = await propertyOf(deal.propertyId);
      expect([Number(p.purchasePrice), p.purchaseDate?.toISOString().slice(0, 10)]).toEqual([7700, "2026-10-09"]);
    });

    it("a bulk close writes each deal its own price and date, and fills each property", async () => {
      const a = await newDeal({ offerAmount: "100" });
      const b = await newDeal({ offerAmount: "200", acceptedAmount: "222" });
      await storage.bulkUpdateDeals(orgId, [a.id, b.id], { status: "closed" }, {
        details: [{ id: a.id, acceptedAmount: "111.25", closingDate: DAY("2026-11-04") }],
      });
      const [da, dbRow] = [await dealOf(a.id), await dealOf(b.id)];
      expect([da.status, Number(da.acceptedAmount), da.closingDate?.toISOString().slice(0, 10)]).toEqual(["closed", 111.25, "2026-11-04"]);
      // No details for b: its own figure stands.
      expect([dbRow.status, Number(dbRow.acceptedAmount), dbRow.closingDate]).toEqual(["closed", 222, null]);
      expect(Number((await propertyOf(a.propertyId)).purchasePrice)).toBe(111.25);
      expect(Number((await propertyOf(b.propertyId)).purchasePrice)).toBe(222);
    });

    it("another organization's deal is not reached through the details", async () => {
      const mine = await newDeal();
      const theirs = await newDeal({}, {}, otherOrgId);
      await storage.bulkUpdateDeals(orgId, [mine.id, theirs.id], { status: "closed" }, {
        details: [{ id: theirs.id, acceptedAmount: "1" }, { id: mine.id, acceptedAmount: "2" }],
      });
      expect(await dealOf(theirs.id)).toMatchObject({ status: "in_escrow", acceptedAmount: null });
      expect(Number((await dealOf(mine.id)).acceptedAmount)).toBe(2);
    });
  });

  it("the Deals header leaves deleted deals out and says how many closes have no price", async () => {
    const { registerDealRoutes } = await import("../../server/routes-deals");
    const [org] = await db.insert(schema.organizations).values({ name: `${tag}h`, slug: `${tag}h`, ownerId: `${tag}h` } as never).returning();
    try {
      await newDeal({ status: "closed", acceptedAmount: "20000" }, {}, org.id);
      await newDeal({ status: "closed" }, {}, org.id);
      await newDeal({ status: "closed", acceptedAmount: "0" }, {}, org.id); // an unfilled amount saved as 0
      await newDeal({ status: "negotiating", offerAmount: "5000" }, {}, org.id);
      await newDeal({ status: "deleted", offerAmount: "900000", acceptedAmount: "900000" }, {}, org.id);
      const app = express();
      app.use((req, _res, next) => {
        Object.assign(req, { organization: org, organizationId: org.id, user: { id: "u" } });
        next();
      });
      registerDealRoutes(app);
      const res = await request(app).get("/api/deals/aggregates");
      expect(res.status).toBe(200);
      expect(res.body.totals).toMatchObject({
        totalDeals: 4, acquisitions: 4, totalPipelineValue: 5000, closedValue: 20000, closedWithoutPriceCount: 2,
      });
      expect(res.body.stages.map((s: { status: string }) => s.status).sort()).toEqual(["closed", "negotiating"]);
      const typed = await request(app).get("/api/deals/aggregates?type=disposition");
      expect(typed.body.totals.totalDeals).toBe(0);
    } finally {
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${org.id}`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${org.id}`);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${org.id}`);
    }
  });

  describe("Pax update_deal", () => {
    const run = async (args: Record<string, unknown>) => {
      const { executeTool } = await import("../../server/ai/tools");
      const org = (await db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId)))[0];
      return executeTool("update_deal", args, org, { origin: "chat" });
    };

    it("a deal that is missing, deleted or another organization's is refused, whatever was to change", async () => {
      const deleted = await newDeal({ status: "deleted", notes: "kept" });
      const theirs = await newDeal({ notes: "theirs" }, {}, otherOrgId);
      for (const deal_id of [2_000_000_000, deleted.id, theirs.id]) {
        for (const change of [{ offerAmount: 5 }, { notes: "hello" }]) {
          const result = await run({ deal_id, ...change });
          expect(JSON.stringify(result)).toContain("No deal with that number is in this account");
          expect(JSON.stringify(result)).not.toContain("updated successfully");
        }
      }
      expect((await dealOf(deleted.id)).notes).toBe("kept");
      expect((await dealOf(theirs.id)).notes).toBe("theirs");
    });

    it("a note is added after the customer's own, not written over them", async () => {
      const deal = await newDeal({ notes: "Seller wants cash." });
      await run({ deal_id: deal.id, notes: "Survey ordered." });
      expect((await dealOf(deal.id)).notes).toBe("Seller wants cash.\n\nSurvey ordered.");
      const blank = await newDeal();
      await run({ deal_id: blank.id, notes: "First note." });
      expect((await dealOf(blank.id)).notes).toBe("First note.");
    });
  });

  describe("a lead that writes back", () => {
    // Stage before the reply → stage after it, by LEAD_STATUS_TRANSITIONS.
    const CASES = [
      ["new", "responded"], ["mailed", "responded"], ["contacted", "responded"], ["dead", "responded"],
      ["under_contract", "under_contract"], ["accepted", "accepted"], ["closed", "closed"], ["qualified", "qualified"],
    ] as const;
    let phone = 5125550100;
    const newLead = async (status: string) =>
      (await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Sam", lastName: tag, status, phone: `+1${phone++}`, email: "seller@example.test" } as never).returning())[0];
    const leadOf = async (id: number) => (await db.select().from(schema.leads).where(eq(schema.leads.id, id)))[0];
    const activity = async (leadId: number, type: string) =>
      db.select().from(schema.leadActivities).where(and(eq(schema.leadActivities.leadId, leadId), eq(schema.leadActivities.type, type)));

    it.each(CASES)("by email from %s → %s, and the reply is kept", async (from, to) => {
      const { processInboundEmail, generateReplyToAddress } = await import("../../server/services/inboundEmailService");
      const lead = await newLead(from);
      const r = await processInboundEmail({ from: "seller@example.test", to: generateReplyToAddress(lead.id, orgId), subject: "Re: closing", textBody: "What time?" });
      expect(r.success).toBe(true);
      expect((await leadOf(lead.id)).status).toBe(to);
      expect(await activity(lead.id, "email_received")).toHaveLength(1);
    });

    it.each(CASES)("by text from %s → %s, and the reply is kept", async (from, to) => {
      const { handleIncomingSMS } = await import("../../server/services/smsService");
      const lead = await newLead(from);
      const r = await handleIncomingSMS(orgId, lead.phone!, "+15125559999", "What time is closing?", `SM${tag}${lead.id}`);
      expect(r).toMatchObject({ success: true, leadId: lead.id });
      expect((await leadOf(lead.id)).status).toBe(to);
      expect(await activity(lead.id, "sms_received")).toHaveLength(1);
    });
  });
});
