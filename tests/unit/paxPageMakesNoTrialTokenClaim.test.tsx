// @vitest-environment jsdom
/**
 * The Pax page counted the customer's trial tokens, badged suggestions "Try
 * Free" and said "This action will use 1 token". A chat message never spends
 * one. The real page says nothing about tokens, and the suggestion lands in the
 * composer.
 *
 * 2026-12-30: trial tokens are retired (founder decision). The answer no longer
 * carries them, and a suggestion above the account's plan must still land in the
 * composer: chat never checked a plan for it, so "Upgrade required" would be untrue.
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
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageName: () => "" }));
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
    tier: "free",
    suggestions: [{ label: "Generate an offer letter", skill: "Deals & Acquisition", actionId: "generate_offer", category: "action", requiredTier: "starter", available: false, currentTier: "free"}],
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={h.client}><CommandCenterPage /></QueryClientProvider>));
  await settle();
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("a suggestion above the plan lands in the composer, with no word of tokens or an upgrade", async () => {
  const suggestion = container.querySelector<HTMLElement>('[data-testid="button-suggestion-0"]');
  expect(suggestion, "the suggestion must render, or this proves nothing").not.toBeNull();
  expect(container.textContent).not.toMatch(/token|try free|starter/i);
  await act(async () => suggestion!.click());
  await settle();
  expect(h.toast).not.toHaveBeenCalled();
  expect([...container.querySelectorAll("textarea")].map((t) => t.value)).toContain("Generate an offer letter");
});
