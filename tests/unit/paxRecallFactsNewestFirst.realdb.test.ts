/**
 * Pax's `recall_facts` returns the org's NEWEST remembered facts, newest first.
 *
 * The tool read `pax_memory` ordered by `updatedAt` ascending with a limit of
 * 10, so an org with more than ten remembered facts got its ten OLDEST back:
 * what Pax learned last week was never recalled while anything older existed.
 * Desk defect from the M-2 population gate (#1043 7902130998); its fix is
 * newest-first. Which people's rows the read may return was carried to the
 * founder and ruled 2026-12-21: the asking person's own only. That is proven
 * in paxRecallIsUserScoped.realdb.test.ts; here the twelve facts are one
 * person's, and that person asks.
 *
 * Seeds twelve facts with explicit, increasing `updatedAt` values and drives
 * the real tool case through `executeTool`.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxRecallFactsNewestFirst");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FACTS = 12;
const PERSON = `recall-person-${suffix}`;

describeReal("recall_facts returns the newest facts first (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org: any;

  const recall = async (args: Record<string, unknown> = {}) => {
    const { executeTool } = await import("../../server/ai/tools");
    const result: any = await executeTool("recall_facts", args, org, { origin: "chat", userId: PERSON } as never);
    expect(result?.success, JSON.stringify(result)).toBe(true);
    return result.data.facts as Array<{ category: string; fact: string; remembered: unknown }>;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    [org] = await db
      .insert(schema.organizations)
      .values({ name: `Recall facts ${suffix}`, slug: `recall-facts-${suffix}`, ownerId: `recall-facts-${suffix}` })
      .returning();
    for (let i = 1; i <= FACTS; i++) {
      const at = new Date(Date.UTC(2026, 0, i));
      await db.insert(schema.paxMemory).values({
        organizationId: org.id,
        userId: PERSON,
        memoryType: "insight",
        key: `fact ${String(i).padStart(2, "0")}`,
        value: { content: `fact ${String(i).padStart(2, "0")}` },
        importance: 8,
        source: "pax_explicit_memory",
        createdAt: at,
        updatedAt: at,
      } as never);
    }
  });

  afterAll(async () => {
    if (!db || !org) return;
    const { eq } = drizzle;
    await db.delete(schema.paxMemory).where(eq(schema.paxMemory.organizationId, org.id));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
  });

  it("with more facts than the limit, the newest ten come back and the two oldest do not", async () => {
    const facts = (await recall()).map((f) => f.fact);
    expect(facts).toHaveLength(10);
    expect(facts).toContain("fact 12");
    expect(facts).not.toContain("fact 01");
    expect(facts).not.toContain("fact 02");
  });

  it("they come back newest first", async () => {
    const facts = (await recall()).map((f) => f.fact);
    expect(facts[0]).toBe("fact 12");
    expect(facts[facts.length - 1]).toBe("fact 03");
  });

  it("an explicit limit keeps the newest", async () => {
    expect((await recall({ limit: 3 })).map((f) => f.fact)).toEqual(["fact 12", "fact 11", "fact 10"]);
  });
});
