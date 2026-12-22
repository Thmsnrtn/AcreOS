// @vitest-environment jsdom
/**
 * Buyer List Health: a buyer with no contact on record is unknown, not stale.
 * With nobody's last contact known there is no percentage to show.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WholesalerWidgets } from "../../client/src/components/dashboard/type-specific-widgets";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function tile(buyerListHealth: Record<string, number>) {
  const payload = {
    hasData: true, speedToCloseDays: null, buyerListHealth, dealFunnel: [], assignmentFeesCents: null,
    avgAssignmentFeeCents: null, assignmentFeeSource: "none", signedAssignmentCount: 0,
  };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(WholesalerWidgets)));
  });
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const at = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent;
  return { pct: at("buyer-list-health-pct"), detail: at("buyer-list-health-detail") };
}

describe("Buyer List Health tile", () => {
  it("nobody's last contact is known: no percentage, and nobody is called stale", async () => {
    expect(await tile({ total: 3, active: 0, stale: 0, unknown: 3 })).toEqual({ pct: "—", detail: "0 stale · 3 with no contact on record of 3 total" });
  });
  it("the percentage is over buyers whose last contact is known", async () => {
    expect(await tile({ total: 5, active: 3, stale: 1, unknown: 1 })).toEqual({ pct: "75%", detail: "1 stale · 1 with no contact on record of 5 total" });
  });
});
