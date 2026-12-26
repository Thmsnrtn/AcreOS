// @vitest-environment jsdom
/**
 * The blind-offer wizard's state picker lists every state. It left out Nevada,
 * Utah, Wyoming, New Jersey and others, so land there could not be priced from
 * a cold start.
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { STATES } from "../../shared/us-states";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";

vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
import BlindOfferWizard from "../../client/src/pages/blind-offer-wizard";

it("offers all 50 states and DC", async () => {
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(
    <TooltipProvider><QueryClientProvider client={new QueryClient()}><BlindOfferWizard /></QueryClientProvider></TooltipProvider>,
  ));
  const trigger = [...container.querySelectorAll('[role="combobox"]')].find((n) => n.textContent?.includes("Select state"))!;
  await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const offered = [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
  expect(offered).toEqual(STATES.map((s) => s.name));
  expect(offered).toHaveLength(51);
  for (const s of ["Nevada", "Utah", "Wyoming", "New Jersey", "Maryland"]) expect(offered).toContain(s);
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
