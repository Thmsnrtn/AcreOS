/**
 * DEFECT-0171 — Pax's lead list filters the WHOLE book, on both dispatch
 * switches.
 *
 * `get_leads` (chat) and `get_leads_view` (support) filtered the capped lead
 * list (the newest 5000) by status, type and county in JS, so "how many leads
 * in Cochise County" counted only what the cap had kept. The county filter is
 * a JS normalisation (trim, lower-case, drop a trailing "county"); SQL now
 * narrows to a superset of its matches and the JS rule still decides.
 *
 * Seeds OLD leads whose counties exercise the normalisation, behind 5000
 * FRESH Pima leads, and drives both real tool cases. Every expected id is
 * picked by hand from the seed below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxGetLeadsReadsWholeBook");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("Pax's lead list filters the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org: any;
  let otherOrgId = 0;
  const id: Record<string, number> = {};

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Pax leads ${tag} ${suffix}`, slug: `pax-leads-${tag}-${suffix}`, ownerId: `pax-leads-${tag}-${suffix}` })
          .returning()
      )[0];
    org = await newOrg("a");
    otherOrgId = (await newOrg("b")).id;

    // OLD leads, one per case, a day apart so "newest first" is fixed.
    const lead = async (key: string, county: string | null, extra: Record<string, unknown> = {}, orgId = org.id, day = 1) => {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: orgId, firstName: "Old", lastName: key, type: "seller", status: "new", county, createdAt: new Date(Date.UTC(2020, 0, day)), ...extra })
        .returning();
      id[key] = l.id;
    };
    await lead("plain", "Cochise County", {}, org.id, 1);
    await lead("spaced", "  COCHISE ", {}, org.id, 2);
    await lead("tabbed", "cochise\tcounty", {}, org.id, 3);
    await lead("hyphen", "Cochise-County", {}, org.id, 4); // "cochise-county": not Cochise
    await lead("contacted", "Cochise", { status: "contacted" }, org.id, 5);
    await lead("buyer", "Cochise", { type: "buyer" }, org.id, 6);
    await lead("deleted", "Cochise", { deletedAt: new Date() }, org.id, 7);
    await lead("noCounty", null, {}, org.id, 8);
    await lead("donaAna", "DOÑA ANA County", {}, org.id, 9);
    // JS lower-cases "İ" to "i" + U+0307; SQL's lower() gives a bare "i", so
    // only the non-ASCII pass-through lets this lead reach the JS rule.
    await lead("dottedI", "İxtlan County", {}, org.id, 11);
    await lead("otherOrg", "Cochise", {}, otherOrgId, 10);

    // 5000 FRESH Pima leads, newer than all of the above.
    const t0 = Date.now() - 60 * 60 * 1000;
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: org.id, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "new", county: "Pima", createdAt: new Date(t0 + g) })),
      );
    }
  }, 300_000);

  afterAll(async () => {
    if (!db || !org) return;
    const { inArray } = drizzle;
    const orgs = [org.id, otherOrgId];
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 120_000);

  it("the capped list really does drop the old leads (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(org.id);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { county: string | null }) => l.county === "Pima")).toBe(true);
  }, 60_000);

  const SWITCHES = [
    { name: "chat", run: async (args: Record<string, unknown>) => (await import("../../server/ai/tools")).executeTool("get_leads", args, org, { origin: "chat" } as never) },
    { name: "support", run: async (args: Record<string, unknown>) => (await import("../../server/ai/supportAgent")).executeSupportTool("get_leads_view", args, org) },
  ];
  const ids = (r: any) => (r.data as Array<{ id: number }>).map((l) => l.id);

  for (const sw of SWITCHES) {
    describe(`${sw.name} switch`, () => {
      it("the county filter finds the old leads by the normalisation, newest first, and nothing else", async () => {
        const r: any = await sw.run({ county: "cochise county" });
        expect(r.success).toBe(true);
        // Newest first: buyer (day 6), contacted (5), tabbed, spaced, plain.
        // Not: the deleted lead, "Cochise-County", another org's lead.
        expect(ids(r)).toEqual([id.buyer, id.contacted, id.tabbed, id.spaced, id.plain]);
        expect(r.matchingTotal).toBe(5);
        expect(r).not.toHaveProperty("coverage");
      }, 60_000);

      it("status and type narrow the whole book", async () => {
        const r: any = await sw.run({ county: "Cochise", status: "new", type: "seller" });
        expect(ids(r)).toEqual([id.tabbed, id.spaced, id.plain]);
        const c: any = await sw.run({ county: "Cochise", status: "contacted" });
        expect(ids(c)).toEqual([id.contacted]);
      }, 60_000);

      it("a county outside ASCII is matched by the same rule", async () => {
        const r: any = await sw.run({ county: "Doña Ana" });
        expect(ids(r)).toEqual([id.donaAna]);
        const d: any = await sw.run({ county: "İxtlan" });
        expect(ids(d)).toEqual([id.dottedI]);
      }, 60_000);

      it("a limit lists the newest matches; the total still counts every one", async () => {
        const r: any = await sw.run({ county: "Cochise", limit: 2 });
        expect(ids(r)).toEqual([id.buyer, id.contacted]);
        expect(r.matchingTotal).toBe(5);
        expect(r.coverage).toBe("Listed the newest 2 of 5 matching leads; the reachability summary covers the listed ones");
      }, 60_000);

      it("unfiltered, the count is the whole live book and the list stays bounded", async () => {
        const r: any = await sw.run({});
        // 5000 fresh + 9 old live leads in this org (deleted and other-org excluded).
        expect(r.matchingTotal).toBe(FRESH + 9);
        expect(r.data).toHaveLength(5000);
        expect(r.coverage).toBe(`Listed the newest 5000 of ${FRESH + 9} matching leads; the reachability summary covers the listed ones`);
      }, 120_000);
    });
  }
});
