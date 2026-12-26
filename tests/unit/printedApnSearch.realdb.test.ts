/**
 * Searching a parcel by the APN printed on the tax bill finds it (2026-12-21).
 *
 * The search box stripped "123-45-678" to `12345678:*`, while Postgres indexes
 * the stored "123-45-678" as three separate tokens, so the number copied off a
 * county letter found nothing. Leads never had their APN searched at all.
 *
 * Runs the real queries on a real database: the search palette, its fallback,
 * and the two list-page searches.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("printedApnSearch.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `apn${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let orm: typeof import("drizzle-orm");
let storage: typeof import("../../server/storage").storage;
let fts: typeof import("../../server/services/fullTextSearch").fullTextSearch;
const orgs: number[] = [];
const ids = { dashed: 0, plain: 0, leadDashed: 0, leadPlain: 0, deletedProperty: 0, deletedLead: 0 };

describe.runIf(realDbAvailable)("search by a printed APN", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ storage } = await import("../../server/storage"));
    ({ fullTextSearch: fts } = await import("../../server/services/fullTextSearch"));
    for (const n of [1, 2]) {
      const [org] = await db.insert(s.organizations)
        .values({ name: `${tag}-${n}`, slug: `${tag}-${n}`, ownerId: `${tag}-owner-${n}` } as never).returning();
      orgs.push(org.id);
    }
    const property = async (organizationId: number, apn: string, over: Record<string, unknown> = {}) =>
      (await db.insert(s.properties).values({ organizationId, apn, county: "Travis", state: "TX", sizeAcres: "1", ...over } as never).returning())[0].id;
    const lead = async (organizationId: number, apn: string, over: Record<string, unknown> = {}) =>
      (await db.insert(s.leads).values({ organizationId, firstName: "Ada", lastName: tag, apn, ...over } as never).returning())[0].id;
    ids.dashed = await property(orgs[0], "123-45-678");
    ids.plain = await property(orgs[0], "98765432", { address: "9 Elm Rd" });
    ids.deletedProperty = await property(orgs[0], "123-45-678-D", { status: "deleted" });
    ids.leadDashed = await lead(orgs[0], "123-45-678");
    ids.leadPlain = await lead(orgs[0], "98765432");
    ids.deletedLead = await lead(orgs[0], "123-45-678", { deletedAt: new Date("2026-12-01T00:00:00Z") });
    await property(orgs[1], "123-45-678");
    await lead(orgs[1], "123-45-678");
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const id of orgs) {
      for (const t of [s.properties, s.leads]) await db.delete(t).where(orm.eq(t.organizationId, id)).catch(() => undefined);
      await db.delete(s.organizations).where(orm.eq(s.organizations.id, id)).catch(() => undefined);
    }
    await pool.end();
  });

  const found = (rows: Array<{ type: string; id: number }>) => rows.map((r) => `${r.type}:${r.id}`).sort();
  const dashed = () => [`lead:${ids.leadDashed}`, `property:${ids.dashed}`].sort();
  const plain = () => [`lead:${ids.leadPlain}`, `property:${ids.plain}`].sort();

  const SEARCHES = {
    "the search box": (q: string) => fts.search(orgs[0], q, 20),
    "its fallback": (q: string) => fts.fallbackSearch(orgs[0], q, 20),
  };
  for (const [name, search] of Object.entries(SEARCHES)) {
    it.each(["123-45-678", "12345678", "123 45 678", "123.45.678", "APN: 123-45-678", "#123-45-678", "123-45-6"])(
      `${name}: %s finds the parcel stored with dashes, once, on both records`,
      async (q) => expect(found(await search(q))).toEqual(dashed()),
    );
    it.each(["98765432", "987-65-432"])(`${name}: %s finds the parcel stored without dashes`, async (q) =>
      expect(found(await search(q))).toEqual(plain()));
    it(`${name}: a different parcel number finds nothing`, async () => expect(await search("123-45-679")).toEqual([]));
  }

  it("says which parcel matched", async () => {
    const rows = await fts.search(orgs[0], "987-65-432", 20);
    for (const r of rows) expect(`${r.title} ${r.subtitle}`).toContain("98765432");
  });

  it("the Leads and Properties page searches find it too", async () => {
    const page = { page: 1, pageSize: 50 } as never;
    for (const q of ["123-45-678", "12345678"]) {
      expect((await storage.getLeadsPaginated(orgs[0], page, { q })).data.map((l) => l.id)).toEqual([ids.leadDashed]);
      expect((await storage.getPropertiesPaginated(orgs[0], page, { q })).data.map((p) => p.id)).toEqual([ids.dashed]);
    }
  });

  it("a name or street search is unchanged by the APN rule", async () => {
    expect(found(await fts.search(orgs[0], "9 Elm", 20))).toEqual([`property:${ids.plain}`]);
    const { apnSearchKey } = await import("@shared/parcel/apnSearch");
    for (const q of ["smith", "123 Main St", "a@b1234.com", "Lot 4", "12"]) expect(apnSearchKey(q), q).toBeNull();
  });
});
