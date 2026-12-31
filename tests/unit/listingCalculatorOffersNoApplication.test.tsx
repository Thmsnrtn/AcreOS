// @vitest-environment jsdom
/**
 * The payment calculator on a listing takes no application (2026-12-30). Its
 * "Apply for This Property" button said "Application submitted" and submitted
 * nothing. It is drawn on every listing card and in the calculator dialog, so
 * the real page is what is read here.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));

import ListingsPage from "../../client/src/pages/listings";

const listing = {
  id: 1, organizationId: 3, propertyId: 7, title: "Ten quiet acres", description: null, askingPrice: "59000", minimumPrice: null,
  sellerFinancingAvailable: true, downPaymentMin: "10", monthlyPaymentMin: null, interestRate: "9.5", termMonths: 120,
  photos: null, status: "draft", syndicationTargets: null,
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]")));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("a financed listing shows its payment and no button that pretends to apply", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["/api/listings"], [listing]);
  await act(async () => root.render(<QueryClientProvider client={client}><ListingsPage /></QueryClientProvider>));
  const detail = container.querySelector('[data-testid="tab-detail-view"]')!;
  await act(async () => { detail.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  expect(container.querySelector('[data-testid="text-calc-down-payment"]')?.textContent).toBe("$5,900");
  expect(container.querySelector('[data-testid="text-calc-monthly-payment"]')?.textContent).toBe("$687");
  const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent ?? "");
  expect(buttons.length).toBeGreaterThan(5);
  expect(buttons.filter((b) => /apply|application/i.test(b))).toEqual([]);
});
