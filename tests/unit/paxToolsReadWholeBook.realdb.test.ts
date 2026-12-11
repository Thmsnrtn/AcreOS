/**
 * DEFECT-0171 — Pax's list, stale-lead and comps tools read the WHOLE book,
 * on both dispatch switches.
 *
 * executeTool (chat) and executeSupportTool (support agent) loaded the
 * capped getters — the newest 5000 properties, deals and leads — and
 * filtered in JS, so a filter could only find what the cap kept. The stale
 * leads are the oldest leads by definition, so "Found 0 leads with no
 * contact" was the answer for any book whose stale leads sat past the cap.
 *
 * This seeds 5000 fresh rows of each in front of a few OLD ones that each
 * tool must find, and drives the real tool cases on both switches. Every
 * expected id and number is counted by hand from the seed below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxToolsReadWholeBook");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("Pax's list, stale-lead and comps tools read the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let org: any;
  let subjectId = 0;
  const oldSoldIds: number[] = [];
  const oldClosedDealIds: number[] = [];
  const staleIds: number[] = [];

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    [org] = await db
      .insert(schema.organizations)
      .values({ name: `Pax tools ${suffix}`, slug: `pax-tools-${suffix}`, ownerId: `pax-tools-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const old = new Date("2020-01-15T12:00:00Z");
    const prop = async (v: Record<string, unknown>) => {
      const [p] = await db
        .insert(schema.properties)
        .values({ organizationId: orgId, apn: `PT-${suffix}-${Math.random()}`, county: "Cochise", state: "AZ", createdAt: old, ...v } as any)
        .returning();
      return p;
    };
    // OLD parcels in Cochise, AZ: the 10-acre owned subject, two sold comps
    // (10 acres at $10,000 and $30,000 → $1,000 and $3,000 an acre), and a
    // deleted sold parcel that is not a comp.
    subjectId = (await prop({ status: "owned", sizeAcres: "10" })).id;
    for (const price of ["10000", "30000"]) oldSoldIds.push((await prop({ status: "sold", sizeAcres: "10", soldPrice: price })).id);
    await prop({ status: "deleted", sizeAcres: "10", soldPrice: "99999" });
    // A sold parcel in another county is not a comp either.
    await prop({ status: "sold", county: "Pima", sizeAcres: "10", soldPrice: "88888" });

    // OLD deals on the subject: two closed dispositions.
    for (let i = 0; i < 2; i++) {
      const [d] = await db
        .insert(schema.deals)
        .values({ organizationId: orgId, propertyId: subjectId, type: "disposition", status: "closed", offerAmount: "100", createdAt: old } as any)
        .returning();
      oldClosedDealIds.push(d.id);
    }

    // OLD leads, never contacted since 2020: three open (stale), one dead,
    // one closed, one soft-deleted — only the three are stale.
    const lead = async (v: Record<string, unknown>) => {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: orgId, firstName: "Old", lastName: "Lead", status: "new", createdAt: old, ...v })
        .returning();
      return l;
    };
    // A waits longest. B and C were created a minute apart a day later, so
    // they wait the same whole number of days and the newer (C) lists first,
    // as the newest-first list's stable sort had it.
    const a = await lead({ createdAt: old });
    const b = await lead({ createdAt: new Date(old.getTime() + 86_400_000) });
    const c = await lead({ createdAt: new Date(old.getTime() + 86_400_000 + 60_000) });
    staleIds.push(a.id, c.id, b.id);
    await lead({ status: "dead" });
    await lead({ status: "closed" });
    await lead({ deletedAt: new Date() });

    // 5000 FRESH rows of each, newer than everything above: Pima prospects,
    // negotiating acquisitions, and leads contacted just now.
    const t0 = Date.now();
    const at = (g: number) => new Date(t0 - 60 * 60 * 1000 + g);
    const [freshParcel] = await db
      .insert(schema.properties)
      .values({ organizationId: orgId, apn: `PT-${suffix}-FP`, county: "Pima", state: "AZ", status: "prospect", sizeAcres: "1", createdAt: at(0) } as any)
      .returning();
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.properties).values(
        gs.map((g) => ({ organizationId: orgId, apn: `PT-${suffix}-F${g}`, county: "Pima", state: "AZ", status: "prospect", sizeAcres: "1", createdAt: at(g) })) as any,
      );
      await db.insert(schema.deals).values(
        gs.map((g) => ({ organizationId: orgId, propertyId: freshParcel.id, type: "acquisition", status: "negotiating", offerAmount: "1", createdAt: at(g) })) as any,
      );
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, status: "contacted", lastContactedAt: new Date(t0), createdAt: at(g) })),
      );
    }
  }, 240_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.deals).where(eq(schema.deals.organizationId, orgId));
    await db.delete(schema.properties).where(eq(schema.properties.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("the capped getters really do drop the old rows (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const props = await storage.getProperties(orgId);
    expect(props.filter((p: { status: string }) => p.status === "sold")).toEqual([]);
    const deals = await storage.getDeals(orgId);
    expect(deals.filter((d: { status: string }) => d.status === "closed")).toEqual([]);
    const leads = await storage.getLeads(orgId);
    expect(leads.map((l: { id: number }) => l.id).filter((id: number) => staleIds.includes(id))).toEqual([]);
  }, 60_000);

  const switches = [
    { name: "chat", run: async (tool: string, args: Record<string, unknown>) => (await import("../../server/ai/tools")).executeTool(tool, args, org, { origin: "chat" } as never) },
    { name: "support", run: async (tool: string, args: Record<string, unknown>) => (await import("../../server/ai/supportAgent")).executeSupportTool(`${tool}_view`, args, org) },
  ] as const;

  for (const sw of switches) {
    it(`${sw.name}: a property filter finds the old parcels`, async () => {
      const r: any = await sw.run("get_properties", { status: "sold" });
      expect(r.success, JSON.stringify(r).slice(0, 300)).toBe(true);
      expect(r.data).toHaveLength(3);
      expect(r.data.filter((p: { county: string }) => p.county === "Cochise").map((p: { id: number }) => p.id).sort((a: number, b: number) => a - b)).toEqual(oldSoldIds);
      // An unfiltered list is still the newest first, at most the cap.
      const all: any = await sw.run("get_properties", {});
      expect(all.data).toHaveLength(5000);
      const two: any = await sw.run("get_properties", { status: "sold", limit: 1 });
      expect(two.data).toHaveLength(1);
    }, 60_000);

    it(`${sw.name}: a deal filter finds the old deals`, async () => {
      const r: any = await sw.run("get_deals", { status: "closed", type: "disposition" });
      expect(r.success, JSON.stringify(r).slice(0, 300)).toBe(true);
      expect(r.data.map((d: { id: number }) => d.id).sort((a: number, b: number) => a - b)).toEqual(oldClosedDealIds);
      const none: any = await sw.run("get_deals", { status: "closed", type: "acquisition" });
      expect(none.data).toEqual([]);
    }, 60_000);

    it(`${sw.name}: the stale leads are the old ones, longest waiting first`, async () => {
      const r: any = await sw.run("get_stale_leads", { daysSinceContact: 14 });
      expect(r.success, JSON.stringify(r).slice(0, 300)).toBe(true);
      expect(r.data.staleCount).toBe(3);
      expect(r.data.listed).toBe(3);
      expect(r.data.staleLeads.map((l: { id: number }) => l.id)).toEqual(staleIds);
      expect(r.data.message).toBe("Found 3 leads with no contact in the last 14 days.");
    }, 60_000);
  }

  it("chat: run_comps finds the old sold comps in the subject's county", async () => {
    const { executeTool } = await import("../../server/ai/tools");
    const r: any = await executeTool("run_comps", { propertyId: subjectId }, org, { origin: "chat" } as never);
    expect(r.success, JSON.stringify(r).slice(0, 300)).toBe(true);
    expect(r.data.compsFound).toBe(2);
    expect(r.data.comparables.map((c: { id: number }) => c.id).sort((a: number, b: number) => a - b)).toEqual(oldSoldIds);
    // $1,000 and $3,000 an acre: median $2,000, times 10 acres.
    expect(r.data.analysis.medianPricePerAcre).toBe(2000);
    expect(r.data.analysis.estimatedValue).toBe(20000);
  }, 60_000);

  it("another org's rows are not read", async () => {
    const r = await import("../../server/storage/paxToolReads");
    const other = orgId + 1_000_000;
    expect(await r.listPropertiesForPax(other, { status: "sold" })).toEqual([]);
    expect(await r.listDealsForPax(other, { status: "closed" })).toEqual([]);
    expect((await r.staleLeadsForPax(other, new Date())).count).toBe(0);
    expect(await r.internalCompsForPax(other, { id: subjectId, county: "Cochise", state: "AZ" })).toEqual([]);
  }, 60_000);
});
