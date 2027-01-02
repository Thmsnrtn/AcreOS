/**
 * The "you've used 80% of your plan" email works from the caps the product
 * enforces.
 *
 * server/services/planLimits.ts held its own copy: Starter 500 leads and Pro
 * 5,000, against enforced caps of 250 and 500, so a Starter account was refused
 * its 251st lead long before 80% of 500. It also held a deals cap no plan has,
 * and told a Free account with four deals it was running out. This runs the
 * real engine; only the database, the usage read and the send are stubbed, and
 * the caps in every expectation come from the canonical table.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { TIER_LIMITS, type SubscriptionTier } from "../../shared/billing/tier-limits";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const S = vi.hoisted(() => ({
  org: { id: 1, name: "Acme", tier: "starter", status: "active" },
  used: {} as Record<string, number>,
  sent: [] as Array<{ to: string; subject: string; html: string; text: string }>,
}));
function chain(rows: unknown[]) {
  const q: Record<string, unknown> = {};
  for (const m of ["from", "where", "limit", "values", "orderBy", "innerJoin", "leftJoin", "groupBy"]) q[m] = () => q;
  q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, bad);
  return q;
}
// Answers by what is asked for: the orgs, a count ("emailed recently?"), the
// owner. The other growth engines run too, and find nobody.
vi.mock("../../server/db", () => ({
  db: {
    select: (f: Record<string, unknown> = {}) =>
      chain("tier" in f && "status" in f && "name" in f ? [S.org] : "c" in f ? [{ c: 0 }] : "email" in f ? [{ email: "owner@example.com", name: "Sam" }] : []),
    insert: () => chain([]),
  },
}));
vi.mock("../../server/services/usageLimits", () => ({
  getAllUsageLimits: async () => ({
    usage: Object.fromEntries((["leads", "properties", "notes"] as const).map((r) => [
      r, { current: S.used[r] ?? 0, limit: TIER_LIMITS[S.org.tier as SubscriptionTier][r] },
    ])),
  }),
}));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: async (m: (typeof S.sent)[number]) => { S.sent.push(m); return { success: true }; } },
}));

async function run(tier: SubscriptionTier, used: Record<string, number>) {
  S.org.tier = tier;
  S.used = used;
  S.sent = [];
  const { runGrowthAutomation } = await import("../../server/jobs/growthAutomation");
  await runGrowthAutomation();
  return S.sent.filter((m) => m.subject.startsWith("You've used"));
}
beforeEach(() => vi.clearAllMocks());

const at = (tier: SubscriptionTier, share: number) => Math.ceil(TIER_LIMITS[tier].leads! * share);

it.each(["free", "starter", "pro"] as const)("a %s account at four fifths of its enforced lead cap is written to, and not before", async (tier) => {
  const [mail] = await run(tier, { leads: at(tier, 0.8) });
  expect(mail?.subject).toContain("You've used 80%");
  expect(mail.text).toContain(`${at(tier, 0.8)} of the ${TIER_LIMITS[tier].leads} leads`);
  expect(await run(tier, { leads: at(tier, 0.8) - 1 })).toEqual([]);
});

it("the next plan's caps are the real ones, and the button opens a real page", async () => {
  const [free] = await run("free", { leads: at("free", 0.9) });
  const s = TIER_LIMITS.starter;
  expect(free.html).toContain(`Starter allows ${s.leads} leads, ${s.properties} properties and ${s.notes} notes.`);
  expect(free.html).toContain("/settings#billing");
  expect(free.html + free.text).not.toMatch(/settings\/billing|unlimited/i);
  const [pro] = await run("pro", { leads: at("pro", 1) });
  expect(pro.html).toContain("Scale allows unlimited leads, unlimited properties and unlimited notes.");
});

it("the closest capped record type is named, and deals are not one", async () => {
  const [mail] = await run("starter", { leads: 10, properties: 45, deals: 49 });
  expect(mail.subject).toContain("90% of your Starter plan's properties");
  expect(await run("free", { leads: 1, deals: 5 })).toEqual([]);
});
