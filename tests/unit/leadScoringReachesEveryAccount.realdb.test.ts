/**
 * Lead scoring and campaign suggestions run for every account that may act, not
 * for one page of a hundred. Both passes read a real database; what they would
 * do for each account is replaced, so nothing is scored and no AI is called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inArray } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("leadScoringReachesEveryAccount.realdb.test.ts");

const H = vi.hoisted(() => ({ scored: [] as number[], suggested: [] as number[], runs: [] as Array<() => Promise<unknown>> }));
vi.mock("../../server/utils/jobRuntime", () => ({
  jobLog: () => undefined,
  trackInterval: (fn: () => void) => { fn(); },
  withJobLock: async (_name: string, _ttl: number, fn: () => Promise<unknown>) => { H.runs.push(fn); },
}));
vi.mock("../../server/services/paxControls", () => ({
  getPaxControls: async () => ({ paused: false, checkFailed: false, leadScoring: true }),
}));
vi.mock("../../server/services/leadNurturer", () => ({
  leadNurturerService: { processLeadsForOrg: async (id: number) => { H.scored.push(id); return { scored: 0, errors: [] }; } },
}));
vi.mock("../../server/services/campaignOptimizer", () => ({
  campaignOptimizerService: { processOrganizationCampaigns: async (id: number) => { H.suggested.push(id); return { processed: 0, totalSuggestions: 0, errors: [] }; } },
}));
vi.mock("../../server/services/jobSupervisor", () => ({ jobSupervisor: { notifyResult: () => undefined } }));

const tag = `lsr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("lead scoring and campaign suggestions", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let ids: number[] = [];
  const named: Record<string, number> = {};

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    const row = (name: string, values: object = {}) => ({ name: `${tag}-${name}`, slug: `${tag}-${name}`, ownerId: `${tag}-${name}`, ...values });
    const rows = await db.insert(s.organizations).values([
      ...Array.from({ length: 205 }, (_, i) => row(`o${i}`)),
      row("trialing", { subscriptionStatus: "trialing" }),
      row("late", { subscriptionStatus: "past_due", dunningStage: "warning" }),
      row("ended", { subscriptionStatus: "cancelled", dunningStage: "cancelled" }),
      row("readonly", { subscriptionStatus: "past_due", dunningStage: "restricted" }),
      row("paused", { subscriptionPaused: true }),
    ] as never).returning({ id: s.organizations.id, name: s.organizations.name });
    ids = rows.map((r) => r.id);
    for (const r of rows) named[r.name.slice(tag.length + 1)] = r.id;
  });
  afterAll(async () => {
    if (!db) return;
    await db.delete(s.organizations).where(inArray(s.organizations.id, ids));
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("each pass reaches every account once, and leaves out the read-only ones", async () => {
    const jobs = await import("../../server/jobs/leadCampaignJobs");
    jobs.startLeadNurturingJob();
    jobs.startCampaignOptimizationJob();
    expect(H.runs).toHaveLength(2);
    for (const r of H.runs) await r();
    const want = ids.filter((id) => id !== named.readonly && id !== named.paused).sort((a, b) => a - b);
    expect(want).toHaveLength(208);
    const mine = new Set(ids);
    expect(H.scored.filter((id) => mine.has(id))).toEqual(want);
    expect(H.suggested.filter((id) => mine.has(id))).toEqual(want);
  });
});
