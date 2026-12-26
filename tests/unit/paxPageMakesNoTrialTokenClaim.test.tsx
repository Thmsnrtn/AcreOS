// @vitest-environment jsdom
/**
 * The Pax page counted the customer's trial tokens, badged suggestions "Try
 * Free" and said "This action will use 1 token". A chat message never spends
 * one: only POST /api/assistant/execute does, and no screen calls it. The real
 * page, with an account that holds tokens, now says nothing about them; the
 * suggestion still lands in the composer.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ client: null as unknown as QueryClient, toast: vi.fn() }));
vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { QueryClient } = await import("@tanstack/react-query");
  h.client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: async () => [] }, mutations: { retry: false } } });
  return { ...actual, queryClient: h.client, apiRequest: async () => new Response("{}") };
});
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1", firstName: "Ann" }, isLoading: false }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => ({ isMobile: false, isTablet: false }) }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn() }));
import CommandCenterPage from "../../client/src/pages/command-center";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
beforeEach(async () => {
  h.toast.mockReset();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("fetch", async () => new Response("[]"));
  h.client.clear();
  h.client.setQueryData(["/api/ai/conversations"], []);
  h.client.setQueryData(["/api/assistant/suggestions"], {
    trialTokens: 5,
    tier: "free",
    suggestions: [{ label: "Generate an offer letter", skill: "Deals & Acquisition", actionId: "generate_offer", category: "action", requiredTier: "starter", available: false, currentTier: "free", canUseTrialToken: true }],
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={h.client}><CommandCenterPage /></QueryClientProvider>));
  await settle();
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("an account holding trial tokens is told nothing about spending them", async () => {
  const suggestion = container.querySelector<HTMLElement>('[data-testid="button-suggestion-0"]');
  expect(suggestion, "the suggestion must render, or this proves nothing").not.toBeNull();
  expect(container.textContent).not.toMatch(/token|try free/i);
  await act(async () => suggestion!.click());
  await settle();
  expect(JSON.stringify(h.toast.mock.calls)).not.toMatch(/token/i);
  expect([...container.querySelectorAll("textarea")].map((t) => t.value)).toContain("Generate an offer letter");
});
