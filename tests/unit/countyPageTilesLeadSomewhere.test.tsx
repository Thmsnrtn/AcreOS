// @vitest-environment jsdom
/**
 * The county page's tiles and its "Import a list" button open the page that
 * holds what they name. Two of them went to /tax-researcher, a retired route
 * that redirects to Deals.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
import CountyDetailPage from "../../client/src/pages/county-detail";
import TaxDelinquentPage from "../../client/src/pages/tax-delinquent";

let root: Root;
let container: HTMLDivElement;
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["/api/target-counties", 7], { id: 7, name: "Shelby", state: "TN", fipsCode: null, status: "active", priority: 1, notes: null, clerkProfile: null });
  qc.setQueryData(["/api/tax-researcher/county-summary", "TN", "Shelby"], {
    state: "TN", county: "Shelby", asOf: "2026-12-21", delinquentLeadsCount: 2, activeCertsCount: 0, overdueCertsCount: 0,
    upcomingAuctions90dCount: 1, worksheetItemsCount: 0,
    distressSignals: { parcelsListed: 0, multiYearDelinquent: 0, amountOwedStated: 0, totalOwedCents: null, medianOwedCents: null, upcomingSales90d: 0, nextSaleDate: null },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await act(async () => root.unmount());
  container.remove();
});

it.each([
  ["Auctions ≤ 90d", "/auction-worksheet"],
  ["Worksheet items", "/auction-worksheet"],
  ["Import a list", "/auction-worksheet"],
  ["Delinquent leads", "/tax-delinquent?state=TN"],
])("%s opens %s", async (label, target) => {
  const loc = memoryLocation({ path: "/counties/7", record: true });
  await act(async () => root.render(
    <Router hook={loc.hook} searchHook={loc.searchHook}><QueryClientProvider client={qc}><CountyDetailPage /></QueryClientProvider></Router>,
  ));
  const el = [...container.querySelectorAll("span, button")].find((n) => n.textContent?.trim() === label)!;
  expect(el, label).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  expect(loc.history.at(-1)).toBe(target);
});

it("the delinquent list opens on the state the tile named", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify({ leads: [], total: 0, summary: { total: 0, critical: 0, withEquity: 0, avgEquityPercent: null } }), { headers: { "Content-Type": "application/json" } });
  }));
  const loc = memoryLocation({ path: "/tax-delinquent?state=TN" });
  await act(async () => root.render(
    <Router hook={loc.hook} searchHook={loc.searchHook}><QueryClientProvider client={qc}><TaxDelinquentPage /></QueryClientProvider></Router>,
  ));
  expect(asked.filter((u) => u.startsWith("/api/tax-delinquent"))).toEqual(["/api/tax-delinquent?state=TN"]);
});
