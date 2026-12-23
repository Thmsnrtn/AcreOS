/**
 * Importing a contact list keeps two people who share a name (2026-12-21).
 *
 * A row with no parcel number was skipped when ANY of name, email or phone
 * matched a lead, so the second John Smith on a list was dropped even with a
 * different email and phone, and the result said only that rows were skipped.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("contactImportKeepsNamesakes.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `nm${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let orm: typeof import("drizzle-orm");
let importLeads: typeof import("../../server/services/importExport").importLeads;
let R: typeof import("../../server/services/leads/contactDedupe").LEAD_SKIP_REASONS;
let orgId = 0;

describe.runIf(realDbAvailable)("contact import: who is already a lead", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ importLeads } = await import("../../server/services/importExport"));
    ({ LEAD_SKIP_REASONS: R } = await import("../../server/services/leads/contactDedupe"));
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;
  }, 120_000);
  beforeEach(() => db.delete(s.leads).where(orm.eq(s.leads.organizationId, orgId)));
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await db.delete(s.leads).where(orm.eq(s.leads.organizationId, orgId)).catch(() => undefined);
      await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  const row = (over: Record<string, string> = {}) => ({ "First Name": "John", "Last Name": tag, ...over });
  const have = (over: Record<string, unknown> = {}) =>
    db.insert(s.leads).values({ organizationId: orgId, firstName: "John", lastName: tag, email: `a@${tag}.test`, phone: "(512) 555-0100", ...over } as never);
  const outcome = async (over: Record<string, string>) => {
    const r = await importLeads([row(over)], orgId);
    expect(r.errors).toEqual([]);
    expect(r.duplicatesSkipped + (r.suppressedSkipped ?? 0) + r.successCount).toBe(1);
    return r.successCount === 1 ? "imported" : r.skipReasons![0].reason;
  };

  it("a second person with the same name and their own email and phone is imported", async () => {
    await have();
    expect(await outcome({ Email: `b@${tag}.test`, Phone: "512-555-0199" })).toBe("imported");
  });

  it("the same name with one detail the lead lacks is imported, so nothing in the row is lost", async () => {
    await have({ phone: null });
    expect(await outcome({ Phone: "512-555-0199" })).toBe("imported");
    await have({ lastName: `${tag}x`, email: null, phone: null, address: "1 Elm St" });
    expect((await importLeads([{ "First Name": "John", "Last Name": `${tag}x`, Address: "9 Oak St" }], orgId)).successCount).toBe(1);
  });

  it("true duplicates are still skipped, each with its reason", async () => {
    await have();
    expect(await outcome({ Email: `A@${tag}.test`, Phone: "512-555-0199" })).toBe(R.email);
    // The stored "(512) 555-0100" and every other way of writing it are one number.
    for (const phone of ["(512) 555-0100", "5125550100", "+1 512.555.0100"]) {
      expect(await outcome({ Email: `b@${tag}.test`, Phone: phone }), phone).toBe(R.phone);
    }
    expect(await outcome({})).toBe(R.name);
  });

  it("someone who opted out is not brought back by a row that does not show it is another person", async () => {
    await have({ email: null, doNotContact: true });
    expect(await outcome({})).toBe(R.optedOut);
    expect(await outcome({ Email: `b@${tag}.test` })).toBe(R.optedOut);
    expect(await outcome({ Phone: "512-555-0100" })).toBe(R.suppressed);
    expect(await outcome({ Phone: "512-555-0199" })).toBe("imported");
  });

  it("the person is found behind any number of namesakes", async () => {
    await db.insert(s.leads).values(
      Array.from({ length: 220 }, (_, i) => ({ organizationId: orgId, firstName: "John", lastName: tag, email: `n${i}@${tag}.test` })) as never,
    );
    await have();
    expect(await outcome({ Email: `a@${tag}.test` })).toBe(R.email);
  });

  it("counts every skip and names the first rows, as the file numbers them", async () => {
    await have();
    const r = await importLeads([row({ Email: `c@${tag}.test` }), ...Array.from({ length: 25 }, () => row())], orgId);
    expect(r).toMatchObject({ successCount: 1, duplicatesSkipped: 25 });
    expect(r.skipReasons).toEqual([{ reason: R.name, count: 25, rows: Array.from({ length: 20 }, (_, i) => i + 3) }]);
    expect(JSON.stringify(r.skipReasons)).not.toContain(tag);
  });

  it("a background job's chunks add up to one list, numbered by the whole file", async () => {
    const { mergeSkipReasons } = await import("../../server/services/importExport");
    const all: import("../../server/services/importExport").ImportSkipReason[] = [];
    mergeSkipReasons(all, [{ reason: "a", count: 2, rows: [2, 3] }], 0);
    mergeSkipReasons(all, [{ reason: "a", count: 1, rows: [2] }, { reason: "b", count: 1, rows: [4] }], 500);
    expect(all).toEqual([{ reason: "a", count: 3, rows: [2, 3, 502] }, { reason: "b", count: 1, rows: [504] }]);
  });
});
