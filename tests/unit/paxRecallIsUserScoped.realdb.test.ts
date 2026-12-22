/**
 * Pax's memory is the person's own (founder ruling 2026-12-21).
 *
 * `recall_facts` read every `pax_memory` row in the org: with no category it
 * put other people's memories, their support history included, into the
 * answer for whoever asked. And `remember_fact` wrote every fact under the
 * literal user "pax", so a fact belonged to nobody. Now:
 *
 *   1. a recall returns the asking person's own rows only: not another
 *      person's (support history included), not the legacy "pax" rows, not
 *      the same user id in another org, not an expired row;
 *   2. a category narrows within the person's own rows, never widens;
 *   3. with no person asking, a recall refuses plainly — an empty list would
 *      claim "you have no memories", which nobody checked (an MCP key has no
 *      person behind it);
 *   4. remember_fact writes under the person, and only that person recalls
 *      it; with no person it refuses and writes nothing.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxRecallIsUserScoped");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const ANA = `ana-${suffix}`;
const BEN = `ben-${suffix}`;

describeReal("Pax recall is user-scoped (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org: any;
  let otherOrg: any;

  const run = async (tool: string, args: Record<string, unknown>, userId: string | undefined, asOrg = org) => {
    const { executeTool } = await import("../../server/ai/tools");
    return (await executeTool(tool, args, asOrg, { origin: "chat", ...(userId ? { userId } : {}) } as never)) as any;
  };
  const recall = async (userId: string | undefined, args: Record<string, unknown> = { query: "" }) => {
    const r = await run("recall_facts", args, userId);
    expect(r?.success, JSON.stringify(r)).toBe(true);
    return (r.data.facts as Array<{ category: string; fact: string }>).map((f) => f.fact).sort();
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const mkOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Recall scope ${tag} ${suffix}`, slug: `recall-scope-${tag}-${suffix}`, ownerId: `recall-scope-${tag}-${suffix}` })
          .returning()
      )[0];
    org = await mkOrg("a");
    otherOrg = await mkOrg("b");
    const row = (o: number, userId: string, memoryType: string, fact: string, extra: Record<string, unknown> = {}) => ({
      organizationId: o,
      userId,
      memoryType,
      key: fact,
      value: { content: fact },
      importance: 8,
      source: "pax_explicit_memory",
      ...extra,
    });
    await db.insert(schema.paxMemory).values([
      row(org.id, ANA, "insight", "ana insight"),
      row(org.id, ANA, "preference", "ana preference"),
      row(org.id, ANA, "insight", "ana expired", { expiresAt: new Date(Date.UTC(2020, 0, 1)) }),
      row(org.id, BEN, "insight", "ben insight"),
      row(org.id, BEN, "issue_history", "ben support history"),
      row(org.id, "pax", "insight", "legacy pax fact"),
      row(otherOrg.id, ANA, "insight", "ana in another org"),
    ] as never);
  });

  afterAll(async () => {
    if (!db || !org) return;
    const { inArray } = drizzle;
    const orgs = [org.id, otherOrg.id];
    await db.delete(schema.paxMemory).where(inArray(schema.paxMemory.organizationId, orgs));
    // The tools write their receipts to the activity log.
    await db.delete(schema.activityLog).where(inArray(schema.activityLog.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  });

  it("with no category, a person recalls only their own unexpired memory", async () => {
    expect(await recall(ANA)).toEqual(["ana insight", "ana preference"]);
    expect(await recall(BEN)).toEqual(["ben insight", "ben support history"]);
  });

  it("a category narrows within the person's own rows", async () => {
    expect(await recall(ANA, { query: "", category: "insight" })).toEqual(["ana insight"]);
    expect(await recall(ANA, { query: "", category: "issue_history" })).toEqual([]);
  });

  it("with no person asking, the recall refuses instead of answering empty", async () => {
    const r = await run("recall_facts", { query: "" }, undefined);
    expect(r?.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/Nothing was recalled/);
    // Nobody's memory leaks into the refusal.
    expect(JSON.stringify(r)).not.toMatch(/ana |ben |legacy/i);
  });

  it("the reader itself fails closed with no person, for any caller that skips the tool", async () => {
    const { recallFacts } = await import("../../server/services/pax/memoryRecall");
    expect(await recallFacts({ organizationId: org.id, userId: null })).toEqual([]);
    expect(await recallFacts({ organizationId: org.id, userId: null, category: "insight" })).toEqual([]);
  });

  it("remember_fact writes under the person, and only they recall it", async () => {
    const r = await run("remember_fact", { fact: "ana wants weekly summaries", category: "preference" }, ANA);
    expect(r?.success, JSON.stringify(r)).toBe(true);
    expect(await recall(ANA)).toContain("ana wants weekly summaries");
    expect(await recall(BEN)).not.toContain("ana wants weekly summaries");
  });

  it("remember_fact with no person refuses and writes nothing", async () => {
    const { and, eq } = drizzle;
    const before = await db.select().from(schema.paxMemory).where(eq(schema.paxMemory.organizationId, org.id));
    const r = await run("remember_fact", { fact: "an orphan fact", category: "insight" }, undefined);
    expect(r?.success).toBe(false);
    // A plain refusal that says why, not a database error surfacing.
    expect(JSON.stringify(r)).toMatch(/Nothing was remembered/);
    const after = await db.select().from(schema.paxMemory).where(eq(schema.paxMemory.organizationId, org.id));
    expect(after).toHaveLength(before.length);
    const orphan = await db
      .select()
      .from(schema.paxMemory)
      .where(and(eq(schema.paxMemory.organizationId, org.id), eq(schema.paxMemory.key, "an orphan fact")));
    expect(orphan).toEqual([]);
  });
});
