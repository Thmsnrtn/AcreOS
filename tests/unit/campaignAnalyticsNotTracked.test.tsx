// @vitest-environment jsdom
/**
 * The campaign analytics panel renders only counted stages, and says which
 * ones are not tracked instead of drawing them at 0.
 *
 * Until 2026-12-18 the funnel was Sent → Delivered → Opened → Clicked →
 * Responded → Deal, and nothing in production ever wrote delivered, opened or
 * clicked — so every campaign showed "Delivered 0 (0.0%)", "Opened 0",
 * "Clicked 0" as if they had been measured. The source-level rule lives in
 * campaignEngagementIsMeasuredOrAbsent.test.ts; this pins the rendered state.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CampaignAnalytics } from "../../client/src/components/campaign-analytics";
import { campaignEngagementNotTrackedSentence } from "../../shared/outreach/campaignEngagement";

let root: Root;
let container: HTMLDivElement;
let qc: QueryClient;

const CAMPAIGN_ID = 7;
const payload = (over: Record<string, unknown> = {}) => ({
  campaign: { id: CAMPAIGN_ID, name: "Spring letters", type: "direct_mail", trackingCode: null, totalSent: 200, totalResponded: 6, spent: "0" },
  metrics: { sent: 200, responded: 6, responsesCount: 6, dealCount: 1, responseRate: "3.00", costPerResponse: "0.00", costPerAcquisition: "0.00", spent: 0 },
  funnel: [
    { stage: "Sent", count: 200 },
    { stage: "Responded", count: 6 },
    { stage: "Deal", count: 1 },
  ],
  responses: [],
  deliveryBreakdown: {},
  notTracked: campaignEngagementNotTrackedSentence(),
  ...over,
});

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["/api/campaigns", CAMPAIGN_ID, "delivery-events"], { rows: [] });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  qc.clear();
  container.remove();
});

async function mount() {
  await act(async () => root.render(<QueryClientProvider client={qc}><CampaignAnalytics campaignId={CAMPAIGN_ID} /></QueryClientProvider>));
}

it("renders only counted funnel stages and says what is not tracked", async () => {
  qc.setQueryData(["/api/campaigns", CAMPAIGN_ID, "analytics"], payload());
  await mount();
  const funnel = container.querySelector('[data-testid="conversion-funnel"]')!;
  expect(funnel).not.toBeNull();
  expect(funnel.querySelector('[data-testid="text-funnel-sent"]')?.textContent).toContain("200");
  expect(funnel.querySelector('[data-testid="text-funnel-responded"]')?.textContent).toContain("6");
  for (const stage of ["delivered", "opened", "clicked"]) {
    expect(funnel.querySelector(`[data-testid="text-funnel-${stage}"]`), stage).toBeNull();
  }
  const note = container.querySelector('[data-testid="text-engagement-not-tracked"]');
  expect(note?.textContent).toBe("Delivery confirmations, opens and clicks aren't tracked for campaigns, so no number is shown for them.");
});

it("says what is not tracked even when an older server omits the sentence", async () => {
  const p = payload();
  delete (p as Record<string, unknown>).notTracked;
  qc.setQueryData(["/api/campaigns", CAMPAIGN_ID, "analytics"], p);
  await mount();
  expect(container.querySelector('[data-testid="text-engagement-not-tracked"]')?.textContent).toBe(campaignEngagementNotTrackedSentence());
});

// 2026-12-21: with no reply logged this printed "0.00%" and "$0.00 per response".
it("says none are logged, instead of a 0% rate at a $0.00 cost", async () => {
  qc.setQueryData(["/api/campaigns", CAMPAIGN_ID, "analytics"], payload({
    metrics: { sent: 200, responded: 0, responsesCount: 0, dealCount: 0, responseRate: null, costPerResponse: null, costPerAcquisition: null, spent: 0 },
    funnel: [{ stage: "Sent", count: 200 }, { stage: "Responded", count: 0 }, { stage: "Deal", count: 0 }],
  }));
  await mount();
  for (const id of ["text-response-rate", "text-cost-per-response", "text-cost-per-acquisition"]) {
    expect(container.querySelector(`[data-testid="${id}"]`)?.textContent, id).toBe("—");
  }
  expect(container.textContent).toContain("None logged, 200 sent");
  expect(container.textContent).toContain("Responses are counted only when they are logged");
});
