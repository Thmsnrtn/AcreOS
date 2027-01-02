// @vitest-environment jsdom
/**
 * The campaigns page and its drawer show logged responses, and say "None
 * logged" where there are none.
 *
 * The drawer printed two figures for the same thing: "Responses" from a column
 * nothing in the app writes (always 0, 0.0%), and "Responses attributed" from
 * leads the customer had edited. Both now come from the logged count the server
 * sends, and none logged is never drawn as a 0% rate.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";

for (const [path, name] of [
  ["campaign-analytics", "CampaignAnalytics"],
  ["ab-test-manager", "AbTestManager"],
  ["campaign-variants-panel", "CampaignVariantsPanel"],
] as const) {
  vi.doMock(`../../client/src/components/${path}`, () => ({ [name]: () => null }));
}
vi.mock("../../client/src/components/settings/mail-lane-card", () => ({ MailLaneCard: () => null }));

let root: Root;
let container: HTMLDivElement;
const campaign = (over: object) => ({
  id: 4, organizationId: 1, name: "Fall letters", type: "direct_mail", status: "active", totalSent: 200, totalResponded: 0,
  optimizationScore: 25, spent: "0", budget: null, content: null, scheduledDate: null, ...over,
});
let list: object[] = [];
let mail: object = {};
let suggestions: { status: number; body: unknown } = { status: 200, body: [] };

beforeEach(() => {
  suggestions = { status: 200, body: [] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/optimizations")) return new Response(JSON.stringify(suggestions.body), { status: suggestions.status, headers: { "Content-Type": "application/json" } });
    const body = url.includes("/mail-attribution") ? mail
      : /\/api\/campaigns(\?|$)/.test(url) ? list
      : url.includes("/api/campaigns/") ? []
      : url.includes("/api/me/permissions") ? { role: "owner", permissions: { canCreateCampaign: true } }
      : url.includes("/api/mailing-orders") ? []
      : url.includes("/api/leads") ? { data: [], total: 0 }
      : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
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

const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
async function openDrawer() {
  const { CampaignsContent } = await import("../../client/src/components/campaigns-content");
  const { getQueryFn } = await import("../../client/src/lib/queryClient");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) } } });
  await act(async () => root.render(<TooltipProvider><QueryClientProvider client={client}><CampaignsContent /></QueryClientProvider></TooltipProvider>));
  await settle();
  await act(async () => byId("card-campaign-4")!.click());
  await settle();
}

it("nothing logged: no 0%, no cost, no score, and a sentence saying what is counted", async () => {
  list = [campaign({})];
  mail = { totalSent: 200, totalCostCents: 20000, attributedResponses: 0, responseRate: null, costPerResponse: null, estimatedDeliveryDate: null, industryBenchmark: null };
  await openDrawer();
  for (const id of ["text-response-rate", "text-drawer-responses", "text-mail-responses"]) {
    expect(byId(id)?.textContent, id).toBe("None logged");
  }
  expect(byId("drawer-response-rate")).toBeNull();
  expect(byId("mail-response-rate")).toBeNull();
  expect(byId("text-replies-counted")?.textContent).toContain("counted only when they are logged");
  expect(container.textContent).not.toMatch(/\b0(\.0)?%/);
  // A score saved from the old false 0% is not shown.
  expect(container.textContent).not.toContain("25/100");
});

it("logged replies: both places in the drawer give the same count and rate", async () => {
  list = [campaign({ totalResponded: 6 })];
  mail = { totalSent: 200, totalCostCents: 20000, attributedResponses: 6, responseRate: 3, costPerResponse: 33.33, estimatedDeliveryDate: null, industryBenchmark: null };
  await openDrawer();
  expect(byId("text-drawer-responses")?.textContent).toBe("6");
  expect(byId("text-mail-responses")?.textContent).toBe("6");
  expect(byId("drawer-response-rate")?.textContent).toContain("3.0%");
  expect(byId("mail-response-rate")?.textContent).toContain("3.0%");
  expect(byId("text-response-rate")?.textContent).toBe("3.0%");
});

it("suggestions that didn't load are not \"No suggestions yet\", and a retry brings them back", async () => {
  list = [campaign({ totalResponded: 6 })];
  mail = { totalSent: 200, totalCostCents: 20000, attributedResponses: 6, responseRate: 3, costPerResponse: 33.33, estimatedDeliveryDate: null, industryBenchmark: null };
  suggestions = { status: 500, body: { error: "X", message: "Something broke", statusCode: 500 } };
  await openDrawer();
  expect(byId("error-state-campaign-suggestions")).not.toBeNull();
  expect(container.textContent).not.toContain("No suggestions yet");

  suggestions = { status: 200, body: [] };
  await act(async () => byId("error-state-campaign-suggestions")!.querySelector<HTMLButtonElement>('[data-testid$="-retry-button"]')!.click());
  await settle();
  expect(byId("error-state-campaign-suggestions")).toBeNull();
  expect(container.textContent).toContain("No suggestions yet");
});
