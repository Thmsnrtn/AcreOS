// @vitest-environment jsdom
/**
 * The Map door's market-heat panel says when "Your counties" is a bounded
 * prefix of the org's inventory, using the server's totalCounties — and says
 * nothing when the list is whole.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MarketHeatPanel } from "../../client/src/components/maps/MarketHeatPanel";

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
});

const county = (n: number) => ({ state: "TX", county: `County ${n}`, hasData: false, privacyFloor: 5 });

async function render(body: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["/api/market-heat/my-counties"], body);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MarketHeatPanel onClose={() => {}} />
      </QueryClientProvider>,
    );
  });
  return container;
}

describe("market heat panel scope line", () => {
  it("states the shown count and the total when the list is partial", async () => {
    const page = await render({ counties: [county(1), county(2)], totalCounties: 52, privacyFloor: 5 });
    expect(page.querySelector('[data-testid="text-market-heat-scope"]')?.textContent).toBe(
      "Showing the 2 counties where you hold the most parcels, of 52 in your inventory.",
    );
  });

  it("says nothing about scope when the list is whole", async () => {
    const page = await render({ counties: [county(1), county(2)], totalCounties: 2, privacyFloor: 5 });
    expect(page.querySelector('[data-testid="text-market-heat-scope"]')).toBeNull();
    expect(page.textContent).toContain("County 1");
  });
});
