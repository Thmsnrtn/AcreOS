// @vitest-environment jsdom
/**
 * What Finance > Analytics says on the page and in its CSV (2026-12-30): note
 * payments are called note payments, sales are called sales, and nothing is
 * called revenue. The figures are in analyticsSaysWhatItCounts.realdb.test.ts.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalyticsContent } from "../../client/src/components/analytics-content";
import { AttributionAnalytics } from "../../client/src/components/attribution-analytics";
import { CohortAnalytics } from "../../client/src/components/cohort-analytics";
import { CohortRetentionDashboard } from "../../client/src/components/cohort-retention-dashboard";
import { TeamDashboardContent } from "../../client/src/components/team-dashboard-content";

let root: Root;
let host: HTMLDivElement;
let answers: Record<string, unknown>;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  answers = {};
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const key = Object.keys(answers).find((k) => String(url).startsWith(k));
    return key ? new Response(JSON.stringify(answers[key]), { status: 200 }) : new Response("{}", { status: 500 });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function show(page: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => {
      const res = await fetch(String(queryKey[0]));
      if (!res.ok) throw new Error("failed");
      return res.json();
    } } },
  });
  await act(async () => root.render(<QueryClientProvider client={qc}>{page}</QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}
const text = () => host.textContent ?? "";
const at = (id: string) => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;

describe("Overview", () => {
  const executive = { totalRevenue: 2400, activeNotesValue: 90000, dealsInPipeline: 2, newLeadCloseRate: 50, hasBoughtNotes: true };
  const load = (over: Record<string, unknown> = {}) => {
    answers["/api/analytics/executive"] = { ...executive, ...over };
    answers["/api/analytics/revenue"] = { revenueOverTime: [{ date: "2026-12-01", revenue: 2400 }], totalRevenue: 2400, receivedLast30Days: 2400 };
  };

  it("shows note payments received, with no MRR, projection or revenue", async () => {
    load();
    await show(<AnalyticsContent />);
    expect(text()).toContain("Note Payments Received");
    expect(at("text-note-payments-30-days")).toBe("$2,400.00 received in the last 30 days");
    expect(text()).toContain("Of the leads added in this period, the share with a closed deal");
    expect(text()).not.toMatch(/MRR|project(ed|ion)|revenue/i);
  });

  it("shows what properties cost and sold for apart, and a dash where nothing closed", async () => {
    const deals = { totalDeals: 9, wonDeals: 5, lostDeals: 0, winRate: 100, dealsByStage: [] };
    load();
    answers["/api/analytics/deals"] = { ...deals, avgPurchasePrice: 15000.01, avgSalePrice: 30000 };
    answers["/api/analytics/velocity"] = { avgDaysPerStage: [], avgTotalDays: 15, bottleneckStage: null };
    await show(<AnalyticsContent />);
    expect([at("text-avg-purchase-price"), at("text-avg-sale-price"), at("text-avg-days-to-close")]).toEqual(["$15.0K", "$30.0K", "15"]);
    expect(text()).not.toContain("Avg Deal Value");
    await act(async () => root.unmount());
    root = createRoot(host);
    answers["/api/analytics/deals"] = { ...deals, avgPurchasePrice: null, avgSalePrice: null };
    answers["/api/analytics/velocity"] = { avgDaysPerStage: [], avgTotalDays: null, bottleneckStage: null };
    await show(<AnalyticsContent />);
    expect([at("text-avg-purchase-price"), at("text-avg-sale-price"), at("text-avg-days-to-close")]).toEqual(["—", "—", "—"]);
  });

  it("says where payments on bought notes are, only to someone who has some", async () => {
    load();
    await show(<AnalyticsContent />);
    expect(at("text-bought-notes-elsewhere")).toContain("Notes you bought, and the payments on them, are not in these figures.");
    expect(host.querySelector('[data-testid="text-bought-notes-elsewhere"] a')?.getAttribute("href")).toBe("/notes");
    await act(async () => root.unmount());
    root = createRoot(host);
    load({ hasBoughtNotes: false });
    await show(<AnalyticsContent />);
    expect(at("text-bought-notes-elsewhere")).toBeNull();
  });

  it("no leads added is no rate, not 0%", async () => {
    load({ newLeadCloseRate: null });
    await show(<AnalyticsContent />);
    expect(text()).toContain("New Leads Closed—No leads added in this period");
  });

  it("the CSV says the same, with no average deal size", async () => {
    load();
    answers["/api/analytics/deals"] = { totalDeals: 9, wonDeals: 5, lostDeals: 0, winRate: 100, dealsByStage: [], avgPurchasePrice: 15000.01, avgSalePrice: null };
    let csv = "";
    const RealBlob = Blob;
    vi.stubGlobal("Blob", class extends RealBlob { constructor(parts: BlobPart[], o?: BlobPropertyBag) { super(parts, o); csv = String(parts[0]); } });
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    await show(<AnalyticsContent />);
    await act(async () => (host.querySelector('[data-testid="button-export-report"]') as HTMLButtonElement).click());
    const rows = csv.split("\n");
    expect(rows).toContain('"Executive","Period","Last 30 days"');
    expect(rows).toContain('"Executive","Note payments received","2400"');
    expect(rows).toContain('"Note payments","Received in the last 30 days","2400"');
    expect(rows).toContain('"Executive","Leads added in the period with a closed deal %","50"');
    expect(rows).toContain('"Executive","Notes you bought","Not in these figures"');
    expect(rows).toContain('"Deals","Average purchase price","15000.01"');
    expect(rows).toContain('"Deals","Average sale price","None recorded"');
    expect(csv).not.toMatch(/revenue|average deal|conversion/i);
  });
});

const MEANS = "Sales are what buyers paid on your closed sale deals, before any costs.";

describe("the tabs that show sales", () => {
  it("Attribution: sales by campaign, what they are, and which are missing; no cost or ROI", async () => {
    const row = { leadsClosed: 1, sales: 30000, salesCount: 1, salesWithoutPrice: 0 };
    answers["/api/analytics/attribution"] = {
      dateRange: { from: "2026-10-01", to: "2026-12-30" },
      byCampaign: [{ name: "Spring letters", channel: "direct_mail", ...row }, { name: "No campaign", channel: null, ...row, sales: null }],
      bySource: [{ name: "direct_mail", channel: null, ...row }],
      summary: { leadsClosed: 2, sales: 30000, salesCount: 2, salesWithoutPrice: 1, salesWithoutLead: 2, topCampaign: "Spring letters", topSource: "direct_mail" },
    };
    await show(<AttributionAnalytics />);
    const note = at("text-attribution-sales-meaning");
    expect(note).toContain(MEANS);
    expect(note).toContain("Contracts you assigned to a buyer are not sales");
    expect(note).toContain("Each sale counts once, for the lead you bought the property from.");
    expect(note).toContain("1 sale left out: no sale price recorded.");
    expect(note).toContain("2 sales left out: no seller lead on the property.");
    const cells = [...host.querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));
    expect(cells).toEqual([["Spring letters", "Direct mail", "1", "$30K"], ["No campaign", "—", "1", "Not recorded"]]);
    expect(text()).not.toMatch(/revenue|ROI|cost\b|touch|conversion/i);
  });

  it("Attribution says it could not load, rather than showing nothing", async () => {
    await show(<AttributionAnalytics />);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Unable to load attribution data.");
  });

  it("Retention: sales and sales per lead", async () => {
    const cohort = {
      cohort: "2026-12-07", cohortDate: "2026-12-07", signups: 2, retention: [{ week: 0, active: 2, rate: 1 }], sales: 30000, salesCount: 1, salesWithoutPrice: 0,
      totalLeads: 2, contacted: 1, converted: 1, contactRate: 0.5, conversionRate: 0.5,
    };
    answers["/api/analytics/cohort-dashboard"] = { granularity: "week", weeksBack: 12, cohorts: [cohort], salesWithoutLead: 1, generatedAt: "2026-12-30T00:00:00Z" };
    await show(<CohortRetentionDashboard />);
    expect(text()).toContain("Sales per lead");
    expect(text()).toContain("$15.0K");
    expect(at("text-retention-sales-meaning")).toContain(MEANS);
    expect(at("text-retention-sales-meaning")).toContain("1 sale left out: no seller lead on the property.");
    expect(text()).not.toMatch(/revenue|created deals/i);
  });

  it("Team: the total, and the sales on nobody's line", async () => {
    const metrics = { leadsAssigned: 1, leadsContacted: 1, leadsConverted: 0, conversionRate: 0, dealsClosed: 1, sales: 30000, tasksCompleted: 0, tasksPending: 0, avgResponseTimeHours: null, avgDaysToClose: null };
    const member = { id: 1, userId: "u", displayName: "Ann Owner", role: "owner", metrics, activityTrends: [] };
    answers["/api/team/performance"] = {
      periodDays: 30, members: [member], leaderboard: [{ rank: 1, ...member }],
      teamTotals: { totalLeads: 1, totalDeals: 2, totalSales: 50000, salesWithoutPrice: 0, salesWithoutMember: 1, totalTasksCompleted: 0, avgConversionRate: 0 },
    };
    await show(<TeamDashboardContent />);
    expect(at("text-team-total-sales")).toBe("$50,000");
    expect(at("text-member-sales-1")).toBe("$30,000");
    expect(at("text-team-sales-meaning")).toContain(MEANS);
    expect(at("text-team-sales-meaning")).toContain("1 sale with no team member on the deal: in the total, on nobody's line.");
    expect(text()).toContain("Sales Leaderboard");
    expect(text()).not.toMatch(/revenue/i);
  });

  it("Cohorts says what counts as closed, and names no best segment when nothing closed", async () => {
    const row = (segment: string, closed: number) => ({ segment, totalLeads: 4, contacted: 0, negotiating: 0, closed, contactedRate: 0, negotiationRate: 0, closedRate: closed / 4, avgDaysToClose: null });
    const report = (cohorts: unknown[]) => ({ segmentBy: "source", cohorts, totalLeads: 8, overallClosedRate: 0, generatedAt: "2026-12-30T00:00:00Z" });
    answers["/api/analytics/cohorts"] = report([row("Referral", 0), row("Mail", 0)]);
    await show(<CohortAnalytics />);
    expect(text()).toContain("A lead counts as closed when a deal on the property it sold has closed: you bought it, or assigned the contract to a buyer.");
    expect(host.innerHTML).toMatch(/Best segment: —/);
    await act(async () => root.unmount());
    root = createRoot(host);
    answers["/api/analytics/cohorts"] = report([row("Referral", 1), row("Mail", 2)]);
    await show(<CohortAnalytics />);
    expect(host.innerHTML).toMatch(/Best segment: Mail/);
  });
});
