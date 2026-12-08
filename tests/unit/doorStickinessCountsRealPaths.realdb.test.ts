/**
 * Founder door stickiness counts the paths customers actually open — against a
 * REAL database. SYNTHETIC data.
 *
 * The metric matched a page view's first path segment against the doors' nav
 * ids. The Map door's id is `map` but it lives at `/maps`, and Pax's id is
 * `ai-hub` but it lives at `/ai`, so both doors read as never opened, whatever
 * customers did. This seeds one synthetic user's sessions and measures the
 * CHANGE in each door's counts, so rows other tests leave behind do not matter.
 *
 *   - /maps on two days                 → Map +1 user, +1 returning
 *   - /ai on one day                    → Pax +1 user, +0 returning
 *   - /deals and /pipeline, same day    → Deals +1 user (one door, not two)
 *   - /money on one day, /finance next  → Finance +1 user, +1 returning
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("doorStickinessCountsRealPaths.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `doors${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;

describe.runIf(realDbAvailable)("door stickiness counts real door paths", () => {
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgId) {
      await db.execute(sql`DELETE FROM user_sessions WHERE org_id = ${orgId}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("a user who opens /maps, /ai, /deals + /pipeline and /money + /finance is counted on those doors", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { computeLeadingIndicators } = await import("../../server/services/leadingIndicators");
    const byFeature = (r: Awaited<ReturnType<typeof computeLeadingIndicators>>) =>
      new Map(r.featureStickiness.map((f) => [f.feature, f]));

    const before = byFeature(await computeLeadingIndicators());
    expect([...before.keys()].sort()).toEqual(["Deals", "Finance", "Map", "Pax", "Today"]);

    const rows = (await db.execute(
      sql`INSERT INTO organizations (name, slug, owner_id) VALUES (${tag}, ${tag}, ${`${tag}-o`}) RETURNING id`,
    )) as unknown as { rows: Array<{ id: number }> };
    orgId = Number(rows.rows[0].id);
    const today = new Date();
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const view = (path: string, at: Date) => ({ path, timestamp: at.toISOString() });
    const views = [
      view("/maps", yesterday),
      view("/maps/parcel/7", today),
      view("/ai", today),
      view("/deals", today),
      view("/pipeline", today),
      view("/money", yesterday),
      view("/finance/notes", today),
    ];
    await db.execute(
      sql`INSERT INTO user_sessions (user_id, org_id, started_at, page_views) VALUES (${`${tag}-u`}, ${orgId}, now(), ${JSON.stringify(views)}::jsonb)`,
    );

    const after = byFeature(await computeLeadingIndicators());
    const delta = (feature: string) => ({
      users: after.get(feature)!.users - before.get(feature)!.users,
      returning: after.get(feature)!.returningUsers - before.get(feature)!.returningUsers,
    });
    expect(delta("Map"), "the Map door (/maps)").toEqual({ users: 1, returning: 1 });
    expect(delta("Pax"), "the Pax door (/ai)").toEqual({ users: 1, returning: 0 });
    expect(delta("Deals"), "the Deals door (/deals and /pipeline are one door)").toEqual({ users: 1, returning: 0 });
    expect(delta("Finance"), "the Finance door (/money and /finance)").toEqual({ users: 1, returning: 1 });
    expect(delta("Today"), "no /today view was seeded").toEqual({ users: 0, returning: 0 });
  });
});
