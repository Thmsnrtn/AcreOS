/**
 * The palette's search (GET /api/search → fullTextSearch.search) finds a parcel
 * by its number however either side is punctuated, against a REAL database.
 * Searching "123-45-678" used to find nothing. SYNTHETIC data, own organizations.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("apnSearch.realdb.test.ts");
const warn = vi.hoisted(() => vi.fn());
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));

const tag = `apns${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("searching by parcel number — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let orgId = 0;
  let otherOrgId = 0;
  const id: Record<string, number> = {};

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { leads, organizations, properties } = await import("@shared/schema");
    const org = async (n: string) => (await db.insert(organizations).values({ name: n, slug: n, ownerId: `${n}-o` } as never).returning())[0].id;
    orgId = await org(tag);
    otherOrgId = await org(`${tag}-other`);
    const property = async (organizationId: number, apn: string, extra: Record<string, unknown> = {}) =>
      (await db.insert(properties).values({ organizationId, apn, county: "Navajo", state: "AZ", sizeAcres: "10", ...extra } as never).returning())[0].id;
    id.dashed = await property(orgId, "123-45-678");
    id.plain = await property(orgId, "98765432");
    id.lettered = await property(orgId, "r0012.034/a");
    id.numbered = await property(orgId, "555-01-001");
    id.street = await property(orgId, "700-22-900", { address: "5550 Main St" });
    await property(orgId, "123-45-678", { status: "deleted" });
    await property(otherOrgId, "123-45-678");
    id.lead = (await db.insert(leads).values({ organizationId: orgId, firstName: "Ana", lastName: "Ruiz", apn: "123-45-678" } as never).returning())[0].id;
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { inArray } = await import("drizzle-orm");
    const { leads, organizations, properties } = await import("@shared/schema");
    const orgs = [orgId, otherOrgId];
    await db.delete(leads).where(inArray(leads.organizationId, orgs));
    await db.delete(properties).where(inArray(properties.organizationId, orgs));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
    await pool.end();
  });

  const find = async (q: string, fn: "search" | "fallbackSearch" = "search") => {
    const { fullTextSearch } = await import("../../server/services/fullTextSearch");
    return (await fullTextSearch[fn](orgId, q, 20)).map((r) => `${r.type}:${r.id}`);
  };

  for (const fn of ["search", "fallbackSearch"] as const) {
    it.each(["123-45-678", "12345678", "123 45 678", "123.45.678"])(`${fn}: %s finds the parcel and the lead, once each, in this organization only`, async (q) => {
      expect((await find(q, fn)).sort()).toEqual([`lead:${id.lead}`, `property:${id.dashed}`]);
    });

    it(`${fn}: a number saved without dashes is found by its printed form`, async () => {
      expect(await find("987-65-432", fn)).toEqual([`property:${id.plain}`]);
    });

    it(`${fn}: letters, dots and slashes, either case`, async () => {
      expect(await find("R0012-034-A", fn)).toEqual([`property:${id.lettered}`]);
    });
  }

  it("the start of a number finds it, and does not outrank a street address", async () => {
    expect(await find("123-45")).toContain(`property:${id.dashed}`);
    expect(await find("5550")).toEqual([`property:${id.street}`, `property:${id.numbered}`]);
  });

  // 2026-12-23: these were /leads?id=, /properties?id=: the whole list opened.
  it.each(["search", "fallbackSearch"] as const)("%s: each result links to its own record", async (fn) => {
    const { fullTextSearch } = await import("../../server/services/fullTextSearch");
    const found = await fullTextSearch[fn](orgId, "123-45-678", 20);
    expect(found.map((r) => r.url).sort()).toEqual([`/leads/${id.lead}`, `/parcels/${id.dashed}`]);
  });

  it("ran the real search, not the fallback", async () => {
    warn.mockClear();
    await find("123-45-678");
    expect(warn).not.toHaveBeenCalled();
  });
});
