/**
 * DEFECT-0171 — Pax's system context states the WHOLE book, not the newest
 * 5000 rows of each list.
 *
 * getSystemContext counted and summed getLeads / getProperties / getDeals /
 * getNotes, each capped at 5000 rows newest first, and gave the model the
 * result as the org's book ("Total: 5000 leads", the acreage, the pipeline
 * value, the serviced balance). Past the cap every one of those figures was
 * the newest slice, stated to the customer as the whole.
 *
 * This seeds 5000 fresh rows of each in front of a handful of OLD ones,
 * proves each capped getter drops the old ones, and reads every figure back
 * through getSystemContext itself. Every expected number is counted by hand
 * from the seed below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxContextReadsWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("Pax's system context reads the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  const t0 = Date.now();
  const oldDealIds: number[] = [];
  const oldNoteIds: number[] = [];

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Pax book ${suffix}`, slug: `pax-book-${suffix}`, ownerId: `pax-book-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const old = new Date("2020-01-15T12:00:00Z");
    // OLD leads: three sellers ("new"), two buyers ("contacted"), one
    // soft-deleted seller (not counted).
    const lead = (v: Record<string, unknown>) =>
      db.insert(schema.leads).values({ organizationId: orgId, firstName: "Old", lastName: "Lead", createdAt: old, ...v }).returning();
    for (let i = 0; i < 3; i++) await lead({ type: "seller", status: "new" });
    for (let i = 0; i < 2; i++) await lead({ type: "buyer", status: "contacted" });
    await lead({ type: "seller", status: "new", deletedAt: new Date() });

    // OLD properties: two owned (10 acres, $1,000 each), one "deleted" (not counted).
    const prop = (v: Record<string, unknown>) =>
      db
        .insert(schema.properties)
        .values({ organizationId: orgId, apn: `PB-${suffix}-${Math.random()}`, county: "Test", state: "TX", createdAt: old, ...v } as any)
        .returning();
    const [owned] = await prop({ status: "owned", sizeAcres: "10", marketValue: "1000" });
    await prop({ status: "owned", sizeAcres: "10", marketValue: "1000" });
    await prop({ status: "deleted", sizeAcres: "99", marketValue: "99999" });

    // OLD deals on the owned parcel: two closed ($100 offers), one "deleted"
    // (administrative, not counted).
    for (const status of ["closed", "closed", "deleted"]) {
      const [d] = await db
        .insert(schema.deals)
        .values({ organizationId: orgId, propertyId: owned.id, type: "disposition", status, offerAmount: "100", createdAt: old } as any)
        .returning();
      if (status !== "deleted") oldDealIds.push(d.id);
    }

    // OLD serviced notes: two active ($100/mo, $1,000 owed, $1,200 lent),
    // one defaulted ($500 lent, $300 still owed — not active, so not in the
    // active balance or cash flow).
    const noteBase = {
      organizationId: orgId,
      interestRate: "6.00",
      termMonths: 120,
      startDate: old,
      firstPaymentDate: new Date("2020-02-15T12:00:00Z"),
      atrExemptionCode: "legacy",
      createdAt: old,
    };
    for (let i = 0; i < 2; i++) {
      const [n] = await db
        .insert(schema.notes)
        .values({ ...noteBase, status: "active", originalPrincipal: "1200", currentBalance: "1000", monthlyPayment: "100" } as any)
        .returning();
      oldNoteIds.push(n.id);
    }
    await db
      .insert(schema.notes)
      .values({ ...noteBase, status: "defaulted", originalPrincipal: "500", currentBalance: "300", monthlyPayment: "50" } as any);

    // 5000 FRESH rows of each, this week, newer than everything above:
    // buyer leads ("contacted"), 1-acre prospects, $1 negotiating
    // acquisitions on the owned parcel, $1/mo active notes owing $10.
    const at = (g: number) => new Date(t0 - 60 * 60 * 1000 + g);
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, type: "buyer", status: "contacted", createdAt: at(g) })),
      );
      await db.insert(schema.properties).values(
        gs.map((g) => ({ organizationId: orgId, apn: `PB-${suffix}-F${g}`, county: "Test", state: "TX", status: "prospect", sizeAcres: "1", createdAt: at(g) })) as any,
      );
      await db.insert(schema.deals).values(
        gs.map((g) => ({ organizationId: orgId, propertyId: owned.id, type: "acquisition", status: "negotiating", offerAmount: "1", createdAt: at(g) })) as any,
      );
      await db.insert(schema.notes).values(
        gs.map((g) => ({ ...noteBase, status: "active", originalPrincipal: "10", currentBalance: "10", monthlyPayment: "1", createdAt: at(g) })) as any,
      );
    }
  }, 240_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.deals).where(eq(schema.deals.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.properties).where(eq(schema.properties.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("the capped getters really do drop the old rows (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { firstName: string }) => l.firstName === "Fresh")).toBe(true);
    const props = await storage.getProperties(orgId);
    expect(props).toHaveLength(5000);
    expect(props.every((p: { status: string }) => p.status === "prospect")).toBe(true);
    const deals = await storage.getDeals(orgId);
    expect(deals).toHaveLength(5000);
    expect(deals.map((d: { id: number }) => d.id)).not.toContain(oldDealIds[0]);
    const notes = await storage.getNotes(orgId);
    expect(notes).toHaveLength(5000);
    expect(notes.map((n: { id: number }) => n.id)).not.toContain(oldNoteIds[0]);
  }, 60_000);

  it("getSystemContext states every lead, property, deal and serviced note", async () => {
    const { getSystemContext, invalidateContextCache } = await import("../../server/services/aiContextAggregator");
    invalidateContextCache(orgId);
    const c = await getSystemContext(orgId);
    const m = c.modules;

    // Leads: 5000 fresh buyers + 3 old sellers + 2 old buyers.
    expect(m.leads.totalCount).toBe(5005);
    expect(m.leads.keyStats.byStatus).toEqual({ contacted: 5002, new: 3 });
    expect(m.leads.keyStats.sellers).toBe(3);
    expect(m.leads.keyStats.buyers).toBe(5002);
    expect(m.leads.recentCount).toBe(5000);
    expect(m.leads.recentItems.map((l: { name: string }) => l.name)).toEqual(
      [5000, 4999, 4998, 4997, 4996].map((g) => `Fresh Lead${g}`),
    );
    expect(c.alerts.newLeads).toBe(3);
    expect(c.quickActions).toContain("Follow up with 3 new leads");

    // Properties: 5000 one-acre prospects + two 10-acre owned at $1,000.
    expect(m.properties.totalCount).toBe(5002);
    expect(m.properties.keyStats.byStatus).toEqual({ prospect: 5000, owned: 2 });
    expect(m.properties.keyStats.totalAcres).toBe(5020);
    expect(m.properties.keyStats.totalValue).toBe(2000);
    expect(m.properties.keyStats.owned).toBe(2);
    expect(m.properties.recentCount).toBe(5000);
    expect(m.properties.recentItems).toHaveLength(5);

    // Deals: 5000 $1 acquisitions + two $100 closed dispositions.
    expect(m.deals.totalCount).toBe(5002);
    expect(m.deals.keyStats.byStatus).toEqual({ negotiating: 5000, closed: 2 });
    expect(m.deals.keyStats.closed).toBe(2);
    expect(m.deals.keyStats.acquisitions).toBe(5000);
    expect(m.deals.keyStats.dispositions).toBe(2);
    // (2027-01-01) Pax is told this is the OPEN deals, so the two closed $100 sales are out.
    expect(m.deals.keyStats.totalPipelineValue).toBe(5000);
    expect(m.deals.recentCount).toBe(5000);

    // Serviced notes: 5000 fresh active + 2 old active + 1 defaulted.
    expect(m.notes.keyStats.serviced).toEqual({ count: 5003, active: 5002, totalPrincipal: 52900, currentBalance: 52000 });
    expect(c.modules.finance.activeNotesCount).toBe(5002);
    expect(c.modules.finance.monthlyCashflow).toBe(5200);
    expect(c.modules.finance.totalOutstanding).toBe(52000);
  }, 60_000);

  it("another org's rows are not counted", async () => {
    const { paxBookContext } = await import("../../server/storage/paxBookContext");
    const b = await paxBookContext(orgId + 1_000_000, new Date(t0 - 7 * 24 * 60 * 60 * 1000));
    expect([b.leads.total, b.properties.total, b.deals.total, b.servicedNotes.count]).toEqual([0, 0, 0, 0]);
    expect([b.properties.totalAcres, b.deals.totalPipelineValue, b.servicedNotes.totalOutstanding]).toEqual([0, 0, 0]);
  }, 60_000);
});
