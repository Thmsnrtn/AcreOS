/**
 * Campaign Optimizer Service — Unit Tests
 *
 * Tests metric calculations, optimization score, and fallback suggestion
 * generation. All DB and storage calls are mocked.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── DB mock ────────────────────────────────────────────────────────────────────
vi.mock("../../server/db", () => ({
  db: {
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }),
  },
}));

// ── Storage mock ───────────────────────────────────────────────────────────────
vi.mock("../../server/storage", () => ({
  storage: {
    createCampaignOptimization: vi.fn().mockResolvedValue({ id: 1 }),
    getCampaigns: vi.fn().mockResolvedValue([]),
    getCampaignsNeedingOptimization: vi.fn().mockResolvedValue([]),
  },
}));

// 2026-12-21: replies are read from the logged rows, not the stored column
// (server/storage/campaignReplies.ts; proven on a real database in
// campaignRepliesAreLogged.realdb.test.ts). Here `replies` is what is logged.
const logged = vi.hoisted(() => ({ replies: 0 }));
vi.mock("../../server/storage/campaignReplies", () => ({
  withLoggedReplies: async (_org: number, rows: object[]) => rows.map((c) => ({ ...c, totalResponded: logged.replies })),
}));

// ── Credits mock ───────────────────────────────────────────────────────────────
vi.mock("../../server/services/credits", () => ({
  usageMeteringService: {
    recordUsage: vi.fn().mockResolvedValue({ insufficientCredits: false }),
  },
}));

const funding = vi.hoisted(() => ({ reserve: vi.fn(async () => ({ ok: false })) }));
vi.mock("../../server/services/paxTurnFunding", () => ({
  paxTurnFunding: async () => ({}),
  reservePaxTurn: funding.reserve,
  settlePaxTurn: vi.fn(),
}));

import { CampaignOptimizerService } from "../../server/services/campaignOptimizer";

// ── Test helpers ───────────────────────────────────────────────────────────────
const makeCampaign = (overrides = {}): any => ({
  id: 1,
  organizationId: 1,
  name: "Test Campaign",
  type: "email",
  subject: "Test Subject",
  content: "Test content for our land offer",
  status: "completed",
  totalSent: 1000,
  totalDelivered: 980,
  totalOpened: 245,
  totalClicked: 12,
  totalResponded: 30,
  spent: "500",
  targetCriteria: {},
  lastOptimizedAt: null,
  optimizationScore: null,
  updatedAt: new Date(),
  ...overrides,
});

// ── Tests ──────────────────────────────────────────────────────────────────────
describe("CampaignOptimizerService", () => {
  let optimizer: CampaignOptimizerService;

  beforeEach(() => {
    vi.clearAllMocks();
    optimizer = new CampaignOptimizerService();
  });

  // ── Metric calculations ────────────────────────────────────────────────────
  describe("analyzeCampaignPerformance — metric calculations", () => {
    // Opens, clicks and deliveries have no writer anywhere in server/
    // (shared/outreach/campaignEngagement.ts; enforced by
    // campaignEngagementIsMeasuredOrAbsent.test.ts). These tests used to pin
    // openRate = totalOpened / totalDelivered — a rate over two counters that
    // are always 0 in production. The invariant now: no such rate is produced,
    // whatever the row happens to hold.
    it("produces no open, click or delivery rate — those counters are not measured", () => {
      const campaign = makeCampaign({
        totalDelivered: 1000,
        totalOpened: 250,
        totalClicked: 10,
      });
      const metrics = optimizer.analyzeCampaignPerformance(campaign);
      expect(Object.keys(metrics).sort()).toEqual(["costPerResponse", "responseRate"]);
      expect(metrics).not.toHaveProperty("openRate");
      expect(metrics).not.toHaveProperty("clickRate");
      expect(metrics).not.toHaveProperty("deliveryRate");
    });

    it("responseRate = totalResponded / totalSent × 100", () => {
      const campaign = makeCampaign({
        totalSent: 1000,
        totalResponded: 20,
      });
      const metrics = optimizer.analyzeCampaignPerformance(campaign);
      expect(metrics.responseRate).toBeCloseTo(2.0, 1);
    });

    it("costPerResponse = spent / totalResponded", () => {
      const campaign = makeCampaign({
        spent: "600",
        totalResponded: 30,
      });
      const metrics = optimizer.analyzeCampaignPerformance(campaign);
      expect(metrics.costPerResponse).toBeCloseTo(20.0, 1);
    });

    it("the unmeasured counters do not move any measured metric", () => {
      const a = optimizer.analyzeCampaignPerformance(makeCampaign({ totalDelivered: 0, totalOpened: 0, totalClicked: 0 }));
      const b = optimizer.analyzeCampaignPerformance(makeCampaign({ totalDelivered: 990, totalOpened: 400, totalClicked: 90 }));
      expect(a).toEqual(b);
    });

    // 2026-12-21: this pinned the defect. Replies count only when logged, so
    // none on record is not a 0% rate at a cost of everything spent.
    it("no logged reply gives no response rate and no cost per response", () => {
      const campaign = makeCampaign({ totalResponded: 0, spent: "500" });
      expect(optimizer.analyzeCampaignPerformance(campaign)).toEqual({ responseRate: null, costPerResponse: null });
    });

    it("all metrics are numeric (no NaN)", () => {
      const campaign = makeCampaign({
        totalSent: 0,
        totalDelivered: 0,
        totalOpened: 0,
        totalClicked: 0,
        totalResponded: 0,
        spent: "0",
      });
      const metrics = optimizer.analyzeCampaignPerformance(campaign);
      expect(metrics.responseRate).not.toBeNaN();
      expect(metrics.costPerResponse).not.toBeNaN();
    });
  });

  // ── Optimization score ─────────────────────────────────────────────────────
  describe("calculateOptimizationScore", () => {
    // 2026-12-21: this used zero responses, which scored 25 from a response
    // rate nobody measured. One logged reply is the poorest measured case.
    it("starts from base of 50 and adjusts up/down based on benchmarks", () => {
      // One response at $1000 spent → both measured metrics below poor
      const zeroCampaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 0,
        totalOpened: 0,
        totalClicked: 0,
        totalResponded: 1,
        spent: "1000",
      });
      const score = optimizer.calculateOptimizationScore(zeroCampaign);
      // 50 base -15 (response) -10 (cost). Opens, clicks and delivery no
      // longer subtract 25 more for numbers nobody measured.
      expect(score).toBe(25);
    });

    it("no logged reply gives no score", () => {
      expect(optimizer.calculateOptimizationScore(makeCampaign({ totalResponded: 0, spent: "1000" }))).toBeNull();
    });

    it("opened / clicked / delivered on the row never move the score", () => {
      const base = { totalSent: 1000, totalResponded: 30, spent: "600" };
      const zeros = makeCampaign({ ...base, totalDelivered: 0, totalOpened: 0, totalClicked: 0 });
      const highs = makeCampaign({ ...base, totalDelivered: 1000, totalOpened: 900, totalClicked: 500 });
      expect(optimizer.calculateOptimizationScore(zeros)).toBe(optimizer.calculateOptimizationScore(highs));
    });

    it("all metrics at 'good' benchmarks produces score >= 80", () => {
      // responseRate >= 3, costPerResponse <= 20
      const goodCampaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 985, // 98.5% delivery
        totalOpened: 250,    // 25.4% open rate
        totalClicked: 13,    // 5.2% click rate
        totalResponded: 30,  // 3% response rate
        spent: "600",        // $20/response
      });
      const score = optimizer.calculateOptimizationScore(goodCampaign);
      // 50 +20 (response) +10 (cost) = 80
      expect(score).toBeGreaterThanOrEqual(80);
    });

    it("score is always clamped between 0 and 100", () => {
      const extremeGood = makeCampaign({
        totalSent: 1000,
        totalDelivered: 1000,
        totalOpened: 1000,
        totalClicked: 1000,
        totalResponded: 1000,
        spent: "100",
      });
      const extremeBad = makeCampaign({
        totalSent: 1000,
        totalDelivered: 0,
        totalOpened: 0,
        totalClicked: 0,
        totalResponded: 1,
        spent: "10000",
      });

      expect(optimizer.calculateOptimizationScore(extremeGood)).toBeLessThanOrEqual(100);
      expect(optimizer.calculateOptimizationScore(extremeBad)).toBeGreaterThanOrEqual(0);
    });

    it("moderate metrics (all at 'poor' benchmark) produces intermediate score", () => {
      // openRate = 15% (poor boundary), clickRate = 2%, responseRate = 1%, costPerResponse = $50
      const moderateCampaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 920,
        totalOpened: 138,    // 15% of 920
        totalClicked: 2.76,  // 2% of 138 → ~3
        totalResponded: 10,  // 1% of 1000
        spent: "500",        // $50/response
      });
      const score = optimizer.calculateOptimizationScore(moderateCampaign);
      // Should be between 20-40 for poor-boundary metrics
      expect(score).toBeGreaterThanOrEqual(20);
      expect(score).toBeLessThanOrEqual(80);
    });
  });

  // ── Issue detection ────────────────────────────────────────────────────────
  describe("identifyIssues", () => {
    it("never raises an open, click or delivery issue — those are not measured", () => {
      // A campaign as production stores it: the three counters at their
      // column default of 0, and good measured response / cost.
      const campaign = makeCampaign({ totalSent: 1000, totalDelivered: 0, totalOpened: 0, totalClicked: 0, totalResponded: 50, spent: "500" });
      const issues = optimizer.identifyIssues(optimizer.analyzeCampaignPerformance(campaign));
      expect(issues).not.toContain("low_open_rate");
      expect(issues).not.toContain("low_click_rate");
      expect(issues).not.toContain("low_delivery_rate");
      expect(issues).toEqual([]);
    });

    it("detects low_response_rate when responseRate < 1", () => {
      const metrics = { responseRate: 0.5, costPerResponse: 20 };
      const issues = optimizer.identifyIssues(metrics);
      expect(issues).toContain("low_response_rate");
    });

    it("detects high_cost_per_response when costPerResponse > 50", () => {
      const metrics = { responseRate: 3, costPerResponse: 100 };
      const issues = optimizer.identifyIssues(metrics);
      expect(issues).toContain("high_cost_per_response");
    });

    it("returns empty array when all metrics are good", () => {
      const metrics = { responseRate: 5, costPerResponse: 15 };
      const issues = optimizer.identifyIssues(metrics);
      expect(issues).toHaveLength(0);
    });
  });

  // 2026-12-21: a campaign with nothing logged is not analyzed at all.
  describe("no logged replies", () => {
    it("asks the AI nothing, saves nothing and does not stamp the campaign as analyzed", async () => {
      logged.replies = 0;
      const { db } = await import("../../server/db");
      const { storage } = await import("../../server/storage");
      // The stored column says 40; nothing is logged. The column is not read.
      const out = await optimizer.optimizeCampaign(makeCampaign({ totalResponded: 40 }));
      expect(out).toMatchObject({ source: "no_replies", score: null, suggestions: [], savedOptimizations: 0 });
      expect(storage.createCampaignOptimization).not.toHaveBeenCalled();
      const set = vi.mocked(db.update).mock.results[0].value.set.mock.calls.at(-1)[0];
      expect(set.optimizationScore).toBeNull();
      expect(set.lastOptimizedAt).toBeNull();
    });

    it("the background run reserves nothing for it", async () => {
      logged.replies = 0;
      const { storage } = await import("../../server/storage");
      vi.mocked(storage.getCampaignsNeedingOptimization).mockResolvedValue([makeCampaign({ status: "active" })]);
      expect(await optimizer.processOrganizationCampaigns(1)).toEqual({ processed: 0, totalSuggestions: 0, creditsUsed: 0, errors: [] });
      expect(funding.reserve).not.toHaveBeenCalled();
    });
  });

  // ── Fallback suggestions ───────────────────────────────────────────────────
  describe("generateFallbackOptimizations", () => {
    // These two used to pin a subject-line suggestion "because your open
    // rate is below 15%" and a CTA suggestion "because your click rate is
    // below 2%" — advice reasoned from counters nothing writes. Rewritten to
    // the new truth: no suggestion cites an open, click or delivery rate.
    it("never suggests a subject-line fix from an open rate — opens are not measured", () => {
      const campaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 0,
        totalOpened: 0,
        totalClicked: 0,
        totalResponded: 20,
        spent: "100",
      });
      const suggestions = optimizer.generateFallbackOptimizations(campaign);
      const text = suggestions.map((s) => `${s.suggestion} ${s.reasoning}`.toLowerCase()).join(" | ");
      expect(text).not.toMatch(/open rate|subject line/);
    });

    it("never suggests a CTA or list-cleaning fix from a click or delivery rate", () => {
      const campaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 0,
        totalOpened: 0,
        totalClicked: 0,
        totalResponded: 20,
        spent: "100",
      });
      const suggestions = optimizer.generateFallbackOptimizations(campaign);
      const text = suggestions.map((s) => `${s.suggestion} ${s.reasoning}`.toLowerCase()).join(" | ");
      expect(text).not.toMatch(/click rate|call-to-action|delivery rate/);
    });

    it("suggests 'Refine target audience' when responseRate < 1", () => {
      const campaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 980,
        totalOpened: 245,
        totalClicked: 12,
        totalResponded: 5,  // 0.5% response rate (poor)
        spent: "100",
      });
      const suggestions = optimizer.generateFallbackOptimizations(campaign);
      const audienceSuggestion = suggestions.find(s =>
        s.type === "audience"
      );
      expect(audienceSuggestion).toBeDefined();
      expect(audienceSuggestion?.priority).toBe("high");
    });

    it("returns empty array when no performance issues exist", () => {
      const campaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 990, // 99% delivery
        totalOpened: 300,    // 30.3% open rate
        totalClicked: 20,    // 6.7% click rate
        totalResponded: 40,  // 4% response rate
        spent: "600",        // $15/response
      });
      const suggestions = optimizer.generateFallbackOptimizations(campaign);
      expect(suggestions).toHaveLength(0);
    });

    it("suggests budget optimization when costPerResponse > $50", () => {
      const campaign = makeCampaign({
        totalSent: 1000,
        totalDelivered: 990,
        totalOpened: 250,
        totalClicked: 15,
        totalResponded: 5,    // low responses → high cost
        spent: "1000",        // $200/response
      });
      const suggestions = optimizer.generateFallbackOptimizations(campaign);
      const budgetSuggestion = suggestions.find(s => s.type === "budget");
      expect(budgetSuggestion).toBeDefined();
    });
  });
});
