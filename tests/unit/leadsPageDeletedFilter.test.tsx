// @vitest-environment jsdom
/** The Leads page's filter has a "Deleted" choice, and choosing it shows deleted leads in place of the table. */
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { navigate } from "wouter/use-browser-location";
import LeadsPage from "@/pages/leads";
import { queryClient } from "@/lib/queryClient";

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1", email: "" }, isLoading: false, isAuthenticated: true, isFounder: false }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/leads/LeadQualityDistribution", () => ({ LeadQualityDistribution: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let mayDelete: boolean;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
beforeEach(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url);
    if (path === "/api/me/permissions") return json({ role: "admin", permissions: { canDeleteLeads: mayDelete, viewOnlyAssignedLeads: false } });
    if (path === "/api/leads/deleted") return json([{ id: 5, firstName: "Dora", lastName: "Gone", email: null, phone: null, city: null, state: null, deletedAt: "2026-06-01T18:00:00Z" }]);
    return json([]);
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; queryClient.clear(); vi.unstubAllGlobals(); });

async function open(shows: string) {
  navigate("/leads?stage=deleted");
  await act(async () => root.render(<QueryClientProvider client={queryClient}><LeadsPage /></QueryClientProvider>));
  for (let i = 0; i < 100 && !document.querySelector(shows); i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}
const filter = () => document.querySelector('[data-testid="select-stage-filter"]')?.textContent;

it("lists deleted leads in place of the table, each with Restore", async () => {
  mayDelete = true;
  await open('[data-testid="row-deleted-lead-5"]');
  expect(filter()).toContain("Deleted");
  expect(document.querySelector('[data-testid="row-deleted-lead-5"]')?.textContent).toContain("Dora Gone");
  expect(document.querySelector('[aria-label="Restore Dora Gone"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Select all leads"]')).toBeNull();
});

it("is not offered to someone who can't delete leads", async () => {
  mayDelete = false;
  await open('[aria-label="Select all leads"]');
  expect(filter()).not.toContain("Deleted");
  expect(document.querySelector('[data-testid="list-deleted-leads"]')).toBeNull();
  expect(document.querySelector('[aria-label="Select all leads"]')).not.toBeNull();
});
