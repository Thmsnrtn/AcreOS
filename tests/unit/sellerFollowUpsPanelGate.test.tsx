// @vitest-environment jsdom
/**
 * Who sees the seller follow-up drafts on a deal: a wholesaler always, anyone
 * else only once the deal has a draft. The account here has the shape the
 * server sends (onboardingData.businessType). Reading the type from `settings`,
 * where nothing writes it, hid the panel from every wholesaler.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SellerFollowUpsPanel } from "../../client/src/components/deals/SellerFollowUpsPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let businessType = "";
let drafts: unknown[] = [];
let container: HTMLDivElement;
let root: Root;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  drafts = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/organization")) return json({ id: 1, name: "Test Org", onboardingData: { businessType }, settings: {} });
    if (url.includes("/seller-follow-ups")) return json(drafts);
    return json([]);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function panel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><SellerFollowUpsPanel dealId={5} /></QueryClientProvider>);
  });
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  return container.querySelector('[data-testid="seller-follow-ups-panel"]');
}

it("a wholesaler sees it on a deal with no drafts yet", async () => {
  businessType = "residential_wholesaler";
  expect(await panel()).not.toBeNull();
});

it("another business type doesn't", async () => {
  businessType = "land_flipper";
  expect(await panel()).toBeNull();
});

it("another business type does once the deal has a draft", async () => {
  businessType = "land_flipper";
  drafts = [{
    id: 1, name: "Checking in", subject: "Checking in", body: "Hi", status: "draft", leadId: 2, offerTemplateId: 3,
    offerTemplateName: "Checking in", factsAsOf: "2026-12-01T00:00:00Z", facts: [], supersedes: null, supersededBy: null,
    stale: false, moved: [], createdAt: "2026-12-01T00:00:00Z", generatedBy: null,
  }];
  expect(await panel()).not.toBeNull();
});
