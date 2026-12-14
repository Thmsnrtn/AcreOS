/**
 * DEFECT-0171 — the sample seeder finds its own rows in the WHOLE book.
 *
 * The seeder found its sample rows by filtering the capped lists (the newest
 * 5000 leads / properties / deals / notes). Sample rows are written at
 * onboarding, so they are an org's OLDEST rows — the first a capped list
 * drops. Behind 5000 newer rows:
 *   - "load sample data" saw no sample rows and seeded a second full set;
 *   - the resume path (markers without the completion flag) matched nothing
 *     and duplicated every row;
 *   - "clear sample data" found nothing and left the whole set in the book.
 *
 * Seeds a land org, back-dates the seed, puts 5000 fresh leads, properties
 * and deals in front of it, and drives the real seeder. A second seeded org is
 * the control: nothing done to the first touches its sample set.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("sampleSeederReadsWholeBook");

const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;
const BUSINESS_TYPE = "land_flipper";

describeReal("the sample seeder reads the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let seeder: typeof import("../../server/services/onboarding/sampleSeeder");
  let orgId = 0;
  let controlOrgId = 0;
  const orgIds: number[] = [];
  let seededSet: SampleSet;
  let controlSet: SampleSet;

  type SampleSet = { leads: number; properties: number; deals: number; notes: number };

  /** Live sample rows, counted by the markers straight from the tables. */
  async function liveSampleSet(org: number): Promise<SampleSet> {
    const { and, eq, isNull, like, ne, inArray, notInArray } = drizzle;
    const { ADMINISTRATIVE_DEAL_STATUSES } = await import("@shared/lifecycle/pipeline-status");
    const leads = await db
      .select({ id: schema.leads.id })
      .from(schema.leads)
      .where(and(eq(schema.leads.organizationId, org), isNull(schema.leads.deletedAt), eq(schema.leads.source, seeder.SAMPLE_LEAD_SOURCE)));
    const props = await db
      .select({ id: schema.properties.id })
      .from(schema.properties)
      .where(and(eq(schema.properties.organizationId, org), ne(schema.properties.status, "deleted"), like(schema.properties.apn, `${seeder.SAMPLE_APN_PREFIX}%`)));
    const propIds = props.map((p: { id: number }) => p.id);
    const deals = propIds.length
      ? await db
          .select({ id: schema.deals.id })
          .from(schema.deals)
          .where(and(eq(schema.deals.organizationId, org), inArray(schema.deals.propertyId, propIds), notInArray(schema.deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])))
      : [];
    const notes = propIds.length
      ? await db.select({ id: schema.notes.id }).from(schema.notes).where(and(eq(schema.notes.organizationId, org), inArray(schema.notes.propertyId, propIds)))
      : [];
    return { leads: leads.length, properties: props.length, deals: deals.length, notes: notes.length };
  }

  async function freshCounts(org: number) {
    const { and, eq, inArray, isNull, like, ne, sql } = drizzle;
    const [l] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.leads)
      .where(and(eq(schema.leads.organizationId, org), isNull(schema.leads.deletedAt), eq(schema.leads.firstName, "Fresh")));
    const [p] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.properties)
      .where(and(eq(schema.properties.organizationId, org), ne(schema.properties.status, "deleted"), like(schema.properties.apn, `F-${suffix}-%`)));
    const [d] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.deals)
      .where(
        and(
          eq(schema.deals.organizationId, org),
          eq(schema.deals.status, "negotiating"),
          inArray(schema.deals.propertyId, db.select({ id: schema.properties.id }).from(schema.properties).where(like(schema.properties.apn, `F-${suffix}-%`))),
        ),
      );
    return { leads: l.n, properties: p.n, deals: d.n };
  }

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    seeder = await import("../../server/services/onboarding/sampleSeeder");

    const newOrg = async (tag: string) => {
      const [org] = await db
        .insert(schema.organizations)
        .values({ name: `Sample book ${tag} ${suffix}`, slug: `sample-book-${tag}-${suffix}`, ownerId: `sample-book-${tag}-${suffix}` } as never)
        .returning();
      orgIds.push(org.id);
      return org.id as number;
    };
    orgId = await newOrg("a");
    controlOrgId = await newOrg("b");

    for (const org of [orgId, controlOrgId]) {
      const res = await seeder.seedSampleDataForOrg(String(org), BUSINESS_TYPE);
      expect(res.seeded).toBe(true);
    }
    seededSet = await liveSampleSet(orgId);
    controlSet = await liveSampleSet(controlOrgId);

    // The seed is the org's oldest data, as it is in a real book.
    const { eq } = drizzle;
    const old = new Date(Date.UTC(2020, 0, 1));
    await db.update(schema.leads).set({ createdAt: old }).where(eq(schema.leads.organizationId, orgId));
    await db.update(schema.properties).set({ createdAt: old }).where(eq(schema.properties.organizationId, orgId));
    await db.update(schema.deals).set({ createdAt: old }).where(eq(schema.deals.organizationId, orgId));
    await db.update(schema.notes).set({ createdAt: old }).where(eq(schema.notes.organizationId, orgId));

    // 5000 fresh real leads, parcels and deals in front of it.
    const t0 = Date.now() - 60 * 60 * 1000;
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "new", createdAt: new Date(t0 + g) })),
      );
      const props = await db
        .insert(schema.properties)
        .values(gs.map((g) => ({ organizationId: orgId, apn: `F-${suffix}-${g}`, state: "CO", county: "Boulder", sizeAcres: "1", status: "owned", createdAt: new Date(t0 + g) })))
        .returning({ id: schema.properties.id });
      await db.insert(schema.deals).values(
        props.map((p: { id: number }, k: number) => ({
          organizationId: orgId,
          propertyId: p.id,
          type: "acquisition",
          status: "negotiating",
          createdAt: new Date(t0 + start + k),
        })),
      );
    }
  }, 300_000);

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    // Sample-shaped rows the seeder wrote and the clear left (the control
    // org's, or the test org's on a failure) go with their org.
    await attempt(seeder.clearSampleDataForOrg(String(controlOrgId)));
    await attempt(seeder.clearSampleDataForOrg(String(orgId)));
    await attempt(db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgIds)));
    await attempt(db.delete(schema.deals).where(inArray(schema.deals.organizationId, orgIds)));
    await attempt(db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgIds)));
    await attempt(db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgIds)));
    await attempt(db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds)));
  }, 300_000);

  it("the seed is a real set, and the capped getters no longer see any of it (the defect's premise)", async () => {
    expect(seededSet.leads).toBeGreaterThan(0);
    expect(seededSet.properties).toBeGreaterThan(0);
    expect(seededSet.deals).toBeGreaterThan(0);
    expect(controlSet).toEqual(seededSet);

    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.some((l: { source?: string | null }) => l.source === seeder.SAMPLE_LEAD_SOURCE)).toBe(false);
    const props = await storage.getProperties(orgId);
    expect(props).toHaveLength(5000);
    expect(props.some((p: { apn?: string | null }) => p.apn?.startsWith(seeder.SAMPLE_APN_PREFIX))).toBe(false);
    const deals = await storage.getDeals(orgId);
    expect(deals).toHaveLength(5000);
    const samplePropIds = new Set(
      (await db.select({ id: schema.properties.id }).from(schema.properties).where(drizzle.like(schema.properties.apn, `${seeder.SAMPLE_APN_PREFIX}%`))).map((p: { id: number }) => p.id),
    );
    expect(deals.some((d: { propertyId: number }) => samplePropIds.has(d.propertyId))).toBe(false);
  }, 120_000);

  it("a repeat seed sees the loaded set and writes nothing", async () => {
    const res = await seeder.seedSampleDataForOrg(String(orgId), BUSINESS_TYPE);
    expect(res.seeded).toBe(false);
    expect({ leads: res.counts.leads, properties: res.counts.properties, deals: res.counts.deals, notes: res.counts.notes }).toEqual(seededSet);
    expect(await liveSampleSet(orgId)).toEqual(seededSet);
  }, 120_000);

  it("a seed that lost its completion flag resumes against the set and duplicates nothing", async () => {
    const { eq } = drizzle;
    const [org] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, orgId));
    const data = { ...((org.onboardingData as Record<string, unknown>) ?? {}) };
    delete data.sampleDataLoaded;
    await db.update(schema.organizations).set({ onboardingData: data }).where(eq(schema.organizations.id, orgId));

    const res = await seeder.seedSampleDataForOrg(String(orgId), BUSINESS_TYPE);
    expect(res.repaired).toBe(true);
    expect(await liveSampleSet(orgId)).toEqual(seededSet);
    // It reports the set it resumed against, and that it wrote none of it
    // (DEFECT-0265 (5): deals and notes used to read 0 here).
    expect({ leads: res.counts.leads, properties: res.counts.properties, deals: res.counts.deals, notes: res.counts.notes }).toEqual(seededSet);
    expect(res.created).toEqual({ leads: 0, properties: 0, deals: 0, notes: 0 });
  }, 120_000);

  it("clear removes the whole sample set and nothing else — in this org or another", async () => {
    const before = await freshCounts(orgId);
    expect(before).toEqual({ leads: FRESH, properties: FRESH, deals: FRESH });

    const { cleared } = await seeder.clearSampleDataForOrg(String(orgId));
    expect(cleared.leads).toBe(seededSet.leads);
    expect(cleared.properties).toBe(seededSet.properties);

    expect(await liveSampleSet(orgId)).toEqual({ leads: 0, properties: 0, deals: 0, notes: 0 });
    expect(await freshCounts(orgId)).toEqual(before);
    expect(await liveSampleSet(controlOrgId)).toEqual(controlSet);
  }, 300_000);
});
