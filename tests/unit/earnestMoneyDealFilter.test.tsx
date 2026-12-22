// @vitest-environment jsdom
/**
 * W-2: the deal page's Earnest money link opens /earnest-money?dealId=N.
 * The tracker must then show THAT deal's deposits only, say so, and offer the
 * way back to every deal. Without the parameter, nothing is filtered.
 *
 * Mounted via react-dom/client + QueryClientProvider with a global fetch mock
 * (the assignmentPanel.test.tsx pattern; no @testing-library).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));

import EarnestMoneyPage from "../../client/src/pages/earnest-money";

const hold = (id: number, dealId: number | null, ref: string) => ({
  id, dealId, amountCents: 500000, status: "held", titleCompany: "SYNTHETIC Title", referenceNumber: ref,
  depositedAt: "2026-12-01", refundableUntilAt: "2026-12-30", releasedAt: null, notes: null,
});

function fetchMock(url: string): Promise<Response> {
  const json = (body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
  if (url.includes("/api/earnest-money/at-risk")) return json({ holds: [], totalAtRiskCents: 0 });
  if (url.includes("/api/earnest-money")) return json({ holds: [hold(1, 5, "REF-DEAL-FIVE"), hold(2, 6, "REF-DEAL-SIX"), hold(3, null, "REF-NO-DEAL")] });
  return json([]);
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => fetchMock(String(input))));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  window.history.pushState({}, "", "/");
});

async function mountAt(url: string) {
  window.history.pushState({}, "", url);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(EarnestMoneyPage)));
  });
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe("the earnest-money tracker opened from a deal", () => {
  it("shows only that deal's deposits, says so, and links back to every deal", async () => {
    await mountAt("/earnest-money?dealId=5");
    const text = container.textContent ?? "";
    expect(text, "the deal's own deposit is missing").toContain("REF-DEAL-FIVE");
    expect(text).not.toContain("REF-DEAL-SIX");
    expect(text).not.toContain("REF-NO-DEAL");
    const banner = container.querySelector('[data-testid="emd-deal-filter"]');
    expect(banner?.textContent).toContain("deal #5");
    expect(banner?.querySelector("a")?.getAttribute("href")).toBe("/earnest-money");
  });

  it("without the parameter, every deposit shows and no filter is claimed", async () => {
    await mountAt("/earnest-money");
    const text = container.textContent ?? "";
    for (const ref of ["REF-DEAL-FIVE", "REF-DEAL-SIX", "REF-NO-DEAL"]) expect(text).toContain(ref);
    expect(container.querySelector('[data-testid="emd-deal-filter"]')).toBeNull();
  });

  it("a junk parameter filters nothing", async () => {
    await mountAt("/earnest-money?dealId=abc");
    expect(container.textContent ?? "").toContain("REF-DEAL-SIX");
    expect(container.querySelector('[data-testid="emd-deal-filter"]')).toBeNull();
  });
});
