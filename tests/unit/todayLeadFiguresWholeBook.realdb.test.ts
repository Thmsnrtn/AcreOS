/**
 * DEFECT-0171 — Today's lead figures are read over the WHOLE lead book.
 *
 * Today took getLeads() — 5000 rows, NEWEST first — and derived from it the
 * three follow-up suggestions (longest waiting first), the hero badge's
 * stalled-lead count and the brief's "not contacted in 14 days" and "new in
 * 24h" counts. Past 5000 the oldest leads — the ones waiting longest — were
 * never seen.
 *
 * Seed: 5000 FRESH leads contacted just now, then a handful of OLD leads that
 * each figure must find (or must not count). Expected values are counted by
 * hand from the seed:
 *   - never1, never2      created 2020, never contacted        → stale, stalled, uncontacted
 *   - month               contacted 30 days ago                → stale, stalled, uncontacted
 *   - tenDays             contacted 10 days ago                → stale (≥7), NOT stalled (<14)
 *   - optedOut            never contacted, optOutDate set      → stalled + uncontacted, never a follow-up
 *   - dead                status dead, never contacted         → none
 *   - converted           status converted, never contacted    → stale (not closed/dead) but NOT stalled
 *   - sample              source sample, never contacted       → stalled, but not in the brief's real count
 *   - deleted             soft-deleted, never contacted        → none
 *   - newToday (×2)       real, created 1h ago, contacted now  → the brief's 24h count (fresh 5000 are created now too)
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("todayLeadFiguresWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

describeReal("Today's lead figures read the whole lead book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  const ids: Record<string, number> = {};
  const now = new Date();

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Today leads ${suffix}`, slug: `today-leads-${suffix}`, ownerId: `today-leads-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const old = new Date("2020-01-15T12:00:00Z");
    const seed = async (key: string, v: Record<string, unknown>) => {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: orgId, firstName: key, lastName: "Lead", status: "new", createdAt: old, ...v })
        .returning();
      ids[key] = l.id;
    };
    // never1 is created before never2: equal wait (999 days), so the newer
    // (never2) ranks first, as Today's stable sort over a newest-first list did.
    await seed("never1", { createdAt: new Date("2020-01-10T12:00:00Z") });
    await seed("never2", {});
    await seed("month", { lastContactedAt: new Date(now.getTime() - 30 * DAY) });
    await seed("tenDays", { lastContactedAt: new Date(now.getTime() - 10 * DAY) });
    await seed("optedOut", { optOutDate: new Date("2021-01-01T00:00:00Z") });
    await seed("dead", { status: "dead" });
    await seed("converted", { status: "converted", lastContactedAt: new Date(now.getTime() - 20 * DAY) });
    await seed("sample", { source: "sample" });
    await seed("deleted", { deletedAt: new Date() });

    // 5000 fresh, contacted-now leads created in the last two hours, all
    // newer than the old rows above, so a newest-first capped read never
    // reaches the old ones. Seeded in chunks through Drizzle.
    const freshBase = now.getTime() - 2 * 60 * 60 * 1000;
    for (let start = 1; start <= 5000; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, 5000 - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({
          organizationId: orgId,
          firstName: "Fresh",
          lastName: `Lead${g}`,
          status: "new",
          lastContactedAt: new Date(now.getTime()),
          createdAt: new Date(freshBase + g),
        })),
      );
    }
    for (const k of ["newToday1", "newToday2"]) {
      await seed(k, { createdAt: new Date(now.getTime() - 60 * 60 * 1000), lastContactedAt: new Date() });
    }
  }, 120_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("the capped getter drops the old leads (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const capped = await storage.getLeads(orgId);
    expect(capped).toHaveLength(5000);
    const seen = new Set(capped.map((l: { id: number }) => l.id));
    expect(["never1", "never2", "month", "tenDays"].filter((k) => seen.has(ids[k]))).toEqual([]);
  }, 60_000);

  it("every figure counts the old leads", async () => {
    const { todayLeadFigures } = await import("../../server/storage/todayLeadFigures");
    const f = await todayLeadFigures(orgId, now);

    // Longest waiting first: the never-contacted (999 days; never2 is newer
    // so it ranks first), then sample (never contacted, created 2020 like
    // never2 — tie on created_at, broken by id ascending: never2 < sample).
    // The opted-out, dead and deleted leads are never follow-ups.
    expect(f.staleFollowUps.map((l) => l.firstName)).toEqual(["never2", "sample", "never1"]);

    // Stalled: open (not closed/dead/converted), uncontacted 14+ days or
    // never — never1, never2, month, optedOut, sample = 5. Not tenDays (10d),
    // dead, converted, deleted, or any fresh lead.
    expect(f.stalledLeads).toBe(5);
    // The brief's real count: the same minus the sample lead.
    expect(f.realUncontacted14d).toBe(4);
    // Created in the last 24h: the 5000 fresh leads and the two new today.
    expect(f.realCreated24h).toBe(5002);
    expect(f.hasAnyLead).toBe(true);
  }, 60_000);

  it("another org's book is not counted", async () => {
    const { todayLeadFigures } = await import("../../server/storage/todayLeadFigures");
    const f = await todayLeadFigures(orgId + 1_000_000, now);
    expect(f).toEqual({ staleFollowUps: [], stalledLeads: 0, realUncontacted14d: 0, realCreated24h: 0, hasAnyLead: false });
  }, 60_000);
});
