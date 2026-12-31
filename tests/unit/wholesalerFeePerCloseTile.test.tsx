// @vitest-environment jsdom
/**
 * The Assignment Fees tile's fee-per-close line (founder ruling
 * 2026-12-08): average assignment fee per closed deal, with honest
 * states — a figure when a close has a countable fee, a plain "no
 * recorded fee yet" when closes exist without one, and nothing at all
 * on payloads that predate the field (the tile's other states are
 * pinned by wholesalerFeeTileRender.test.tsx and must not move).
 * (@testing-library/react is not a dependency; mounted via react-dom/client.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WholesalerWidgets } from "../../client/src/components/dashboard/type-specific-widgets";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const base = {
  hasData: true,
  speedToCloseDays: 10,
  buyerListHealth: { total: 0, active: 0, stale: 0 },
  dealFunnel: [{ stage: "Closed", count: 2 }],
  assignmentFeesCents: 2_100_000,
  avgAssignmentFeeCents: 1_050_000,
  assignmentFeeSource: "assignments",
  signedAssignmentCount: 2,
};

async function mount(payload: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify({ ...base, ...payload }), { status: 200, headers: { "Content-Type": "application/json" } }),
  ));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: qc }, React.createElement(WholesalerWidgets)));
  });
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return container.textContent ?? "";
}

describe("fee-per-close line on the Assignment Fees tile", () => {
  it("renders the average fee per close when closes have countable fees", async () => {
    const text = await mount({ feePerCloseCents: 900_000, feePerCloseCount: 2 });
    expect(text).toContain("$9,000 avg fee per close");
    expect(container.querySelector('[data-testid="fee-per-close-value"]')).not.toBeNull();
    expect(text).toContain("$10,500 avg per assigned deal"); // one fee per deal since 2026-12-30
  });

  it("closes without a recorded fee → the plain none line, no invented figure", async () => {
    const text = await mount({ feePerCloseCents: null, feePerCloseCount: 0 });
    expect(text).toContain("No closed deal has a recorded fee yet");
    expect(container.querySelector('[data-testid="fee-per-close-value"]')).toBeNull();
    expect(text).not.toContain("avg fee per close");
  });

  it("a payload without the fee-per-close fields renders neither line", async () => {
    const text = await mount({});
    expect(text).not.toContain("avg fee per close");
    expect(text).not.toContain("No closed deal has a recorded fee yet");
    expect(container.querySelector('[data-testid="fee-per-close-value"]')).toBeNull();
    expect(container.querySelector('[data-testid="fee-per-close-none"]')).toBeNull();
  });
});
