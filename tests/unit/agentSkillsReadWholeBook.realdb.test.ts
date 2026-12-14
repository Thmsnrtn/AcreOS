/**
 * DEFECT-0171 — two agent skills read the WHOLE book, and the list scrub
 * reports only what it did.
 *
 * `scrubLeadList` scrubbed every lead in the org (the newest 5000), recorded
 * the result as the named list's, counted an address "invalid" whenever the
 * parcel source could not answer, sent its lookups at coordinates (0, 0) with
 * the lead's CITY as its county, and reported an "enriched" count and a cost
 * for enrichment it never performed. `marketAnalysis` counted and averaged the
 * county's properties from the capped list.
 *
 * Seeds 5000 fresh leads and properties outside the list and the county in
 * front of a handful of OLD ones inside them, and runs both skills through the
 * real registry. The parcel source and the model are stubbed; every expected
 * number is counted by hand from the seed below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

const H = vi.hoisted(() => ({
  lookups: [] as Array<Record<string, unknown>>,
  answer: new Map<string, "found" | "none" | "throw">(),
  prompts: [] as string[],
}));

vi.mock("../../server/services/data-source-broker", async (importOriginal) => {
  const real: any = await importOriginal();
  return {
    ...real,
    dataSourceBroker: {
      ...real.dataSourceBroker,
      lookup: async (_category: string, opts: Record<string, unknown>) => {
        H.lookups.push(opts);
        const a = H.answer.get(String(opts.address));
        if (a === "throw") throw new Error("source down");
        return { success: a === "found", data: a === "found" ? { apn: "x" } : null, source: { id: 1, title: "t", tier: "free", costCents: 0 }, fromCache: false, lookupTimeMs: 1, fallbacksUsed: [] };
      },
    },
  };
});
vi.mock("../../server/utils/openaiClient", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  requireOpenAIClient: () => ({}),
}));
vi.mock("../../server/services/aiSpendGuard", () => ({
  assertAiSpendAllowed: async () => undefined,
  meteredChatCompletion: async (_client: unknown, params: { messages: Array<{ role: string; content: string }> }) => {
    H.prompts.push(params.messages.find((m) => m.role === "user")?.content ?? "");
    return { choices: [{ message: { content: JSON.stringify({ recommendation: "Hold", recommendationReason: "test" }) } }] };
  },
}));

useRealDb("agentSkillsReadWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("agent skills read the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;
  let listId = 0;
  const id: Record<string, number> = {};
  const t0 = Date.now();

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const org = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Skills book ${tag} ${suffix}`, slug: `skills-book-${tag}-${suffix}`, ownerId: `skills-book-${tag}-${suffix}` })
          .returning()
      )[0].id as number;
    orgId = await org("a");
    otherOrgId = await org("b");

    listId = (
      await db
        .insert(schema.marketingLists)
        .values({ organizationId: orgId, name: `TX list ${suffix}`, source: "custom", filters: { states: ["TX"] }, invalidAddresses: 7 })
        .returning()
    )[0].id;

    // OLD Texas leads (list members) and one Colorado lead, a day apart.
    const old: Array<[string, Record<string, unknown>]> = [
      ["found", { state: "TX", county: "Bastrop", city: "Elgin", address: "1 Found Rd" }],
      ["none", { state: "TX", county: "Bastrop", city: "Elgin", address: "2 None Rd" }],
      ["throws", { state: "TX", county: "Bastrop", city: "Elgin", address: "3 Throw Rd" }],
      ["noCoords", { state: "TX", county: "Bastrop", city: "Elgin", address: "4 Nocoord Rd" }],
      ["noAddress", { state: "TX", county: "Bastrop", city: "Elgin", address: null }],
      ["dupOf1", { state: "TX", county: "Bastrop", city: "Elgin", address: "1 Found Rd" }],
      ["colorado", { state: "CO", county: "Boulder", city: "Lyons", address: "5 Mountain Rd" }],
      ["deleted", { state: "TX", county: "Bastrop", city: "Elgin", address: "6 Gone Rd", deletedAt: new Date() }],
    ];
    for (const [i, [name, extra]] of old.entries()) {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: orgId, firstName: "Old", lastName: name, type: "seller", status: "new", createdAt: new Date(Date.UTC(2020, 0, 1 + i)), ...extra })
        .returning();
      id[name] = l.id;
    }
    H.answer.set("1 Found Rd", "found");
    H.answer.set("2 None Rd", "none");
    H.answer.set("3 Throw Rd", "throw");

    // Each old Texas lead with an address gets a Bastrop property; noCoords' has none.
    const prop = (sellerId: number | null, extra: Record<string, unknown>) => ({
      organizationId: orgId, apn: `APN-${suffix}-${Math.random().toString(36).slice(2, 8)}`, state: "TX", county: "Bastrop", sizeAcres: "1", status: "owned", sellerId,
      createdAt: new Date(Date.UTC(2020, 1, 1)), ...extra,
    });
    await db.insert(schema.properties).values([
      prop(id.found, { latitude: "30.11", longitude: "-97.31", marketValue: "100000" }),
      prop(id.none, { latitude: "30.12", longitude: "-97.32", marketValue: "200000" }),
      prop(id.throws, { latitude: "30.13", longitude: "-97.33" }),
      prop(id.noCoords, {}),
      // Not counted: marked deleted, and another org's Bastrop property.
      prop(null, { status: "deleted", marketValue: "999999" }),
      { ...prop(null, { marketValue: "777777" }), organizationId: otherOrgId },
    ]);

    // 5000 FRESH Colorado leads and Boulder properties, newer than all of the above.
    const at = (g: number) => new Date(t0 - 60 * 60 * 1000 + g);
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "new", state: "CO", county: "Boulder", createdAt: at(g) })),
      );
      await db.insert(schema.properties).values(
        gs.map((g) => ({ organizationId: orgId, apn: `F-${suffix}-${g}`, state: "CO", county: "Boulder", sizeAcres: "1", status: "owned", createdAt: at(g) })),
      );
    }
  }, 300_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { inArray } = drizzle;
    const orgs = [orgId, otherOrgId];
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.marketingLists).where(inArray(schema.marketingLists.organizationId, orgs));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 120_000);

  it("the capped getters really do drop the old rows (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { state: string | null }) => l.state === "CO")).toBe(true);
    const props = await storage.getProperties(orgId);
    expect(props).toHaveLength(5000);
    expect(props.every((p: { county: string }) => p.county === "Boulder")).toBe(true);
  }, 60_000);

  it("scrubLeadList scrubs the list's members and records only what it measured", async () => {
    const { skillRegistry } = await import("../../server/services/agent-skills");
    H.lookups.length = 0;
    const res = await skillRegistry.executeSkill("scrubLeadList", { listId }, { organizationId: orgId } as any);
    expect(res.success).toBe(true);
    // Members: the six live Texas leads (not Colorado, not the deleted one,
    // not the 5000 fresh Colorado leads). dupOf1 repeats found's address.
    // Kept 5: found verified; none (source said no), throws, noCoords, noAddress unverified.
    expect(res.data).toEqual({ members: 6, kept: 5, duplicates: 1, verified: 1, unverified: 4, addressesChecked: true });
    expect(res).not.toHaveProperty("costIncurred");

    // Lookups only where there is an address AND the lead's property has
    // coordinates — sent at those coordinates, with the lead's county.
    expect(H.lookups.map((l) => l.address).sort()).toEqual(["1 Found Rd", "2 None Rd", "3 Throw Rd"]);
    for (const l of H.lookups) {
      expect(l.latitude).not.toBe(0);
      expect(l.longitude).not.toBe(0);
      expect(l.county).toBe("Bastrop");
    }

    const [row] = await db.select().from(schema.marketingLists).where(drizzle.eq(schema.marketingLists.id, listId));
    expect(row).toMatchObject({ status: "scrubbed", totalRecords: 6, validRecords: 1, duplicatesRemoved: 1, invalidAddresses: null });
  }, 120_000);

  it("scrubLeadList without address checks keeps every non-duplicate member valid and calls no source", async () => {
    const { skillRegistry } = await import("../../server/services/agent-skills");
    H.lookups.length = 0;
    const res = await skillRegistry.executeSkill("scrubLeadList", { listId, options: { validateAddresses: false } }, { organizationId: orgId } as any);
    expect(res.success).toBe(true);
    expect(res.data).toEqual({ members: 6, kept: 5, duplicates: 1, verified: 0, unverified: 0, addressesChecked: false });
    expect(H.lookups).toHaveLength(0);
    const [row] = await db.select().from(schema.marketingLists).where(drizzle.eq(schema.marketingLists.id, listId));
    expect(row).toMatchObject({ totalRecords: 6, validRecords: 5, duplicatesRemoved: 1 });
  }, 120_000);

  it("marketAnalysis counts and averages the county over the whole book", async () => {
    const { skillRegistry } = await import("../../server/services/agent-skills");
    H.prompts.length = 0;
    const res = await skillRegistry.executeSkill("marketAnalysis", { state: "tx", county: "BASTROP" }, { organizationId: orgId } as any);
    expect(res.success).toBe(true);
    // Four live Bastrop properties; two carry a value: (100000 + 200000) / 2.
    expect(res.data).toMatchObject({ internalPropertyCount: 4, avgMarketValue: 150000 });
    expect(H.prompts).toHaveLength(1);
    expect(H.prompts[0]).toContain("Internal data: 4 properties tracked in this county, average market value $150,000");
  }, 60_000);

  it("another org's book is not counted", async () => {
    const { countyPropertyFigures } = await import("../../server/storage/countyPropertyFigures");
    expect(await countyPropertyFigures(otherOrgId, "TX", "Bastrop")).toEqual({ propertyCount: 1, avgMarketValue: 777777 });
  }, 60_000);
});
