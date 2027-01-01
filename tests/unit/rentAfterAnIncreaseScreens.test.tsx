// @vitest-environment jsdom
/**
 * After a scheduled rent increase, the real Leases, Rent roll and Properties
 * pages show the rent now, not the rent the lease started at. `fetch` answers in
 * the shape rentAfterAnIncrease.realdb.test.ts pins on the real routes. The
 * steps card itself is in commercialPanel.test.tsx. SYNTHETIC data.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";

vi.mock("wouter", async (original) => ({
  ...(await original<object>()),
  useSearch: () => "",
  useLocation: () => ["/", () => undefined],
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-persona", () => ({ useTerm: (k: string) => k, usePersona: () => "landlord" }));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useOrganization: () => ({ data: { id: 1, onboardingData: { businessType: "commercial" } } }),
  useUserPermissions: () => ({ data: { role: "owner" }, isError: false }),
}));
vi.mock("@/components/property-map-lazy", () => ({ PropertyMap: () => null, SinglePropertyMap: () => null, StaticPropertyMap: () => null }));
vi.mock("@/components/pax-context-button", () => ({ PaxContextButton: () => null }));
vi.mock("@/components/land-credit-badge", () => ({ LandCreditBadge: () => null }));
vi.mock("@/components/saved-views-selector", () => ({ SavedViewsSelector: () => null }));

const ID = "aaaaaaaa-0000-4000-8000-000000000001";
/** Started at $5,000.00; $5,500.00 now. */
const LEASE = {
  id: ID, propertyId: 7, unitLabel: null, label: "1 Test Rd", status: "active", startDate: "2026-01-01", endDate: null,
  monthlyRentCents: 500_000, currentRentCents: 550_000, rentDueDayOfMonth: 1, securityDepositCents: 0, isSection8: false,
  state: "TX", versionNumber: 1, pastEnd: null, deposit: { totalCents: 0, record: { returned: null, statement: null, kept: [] } },
};
const HOUSE = {
  id: 7, organizationId: 1, apn: "1-2", county: "Travis", state: "TX", sizeAcres: "0.2", status: "owned", address: "1 Test Rd",
  city: "Austin", purchasePrice: "100000", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

function answer(url: string): unknown {
  if (url === "/api/leases") return { leases: [LEASE] };
  if (url === `/api/leases/${ID}/ledger`) {
    return { lease: LEASE, charges: [], unappliedPayments: [], totals: { totalDueCents: 0, totalPaidCents: 0, totalBalanceCents: 0, totalLateFeesCents: 0 } };
  }
  if (url === "/api/rent/aging") {
    return { asOf: "2027-01-15", totalsByBucket: {}, charges: [{
      id: "c1", lease_id: ID, lease_label: "1 Test Rd", charged_for_month: "2027-01-01", due_date: "2027-01-01",
      amount_cents: 550_000, balance_cents: 550_000, late_fee_cents: 0, legal_posture: "late", days_overdue: 14,
    }] };
  }
  if (url === "/api/rent-charges/scheduled-preview") return { throughDate: "2027-01-15", leases: [], pastEnd: [] };
  if (url === "/api/late-fee-rules") return { rules: [] };
  if (url === "/api/rent/late-fee-proposals") return { proposals: [] };
  if (url.startsWith("/api/properties?")) return { data: [HOUSE], total: 1, page: 1, pageSize: 25, totalPages: 1 };
  return {};
}

let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function mount(Page: React.ComponentType) {
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(TooltipProvider, null, React.createElement(Page))));
  });
  await flush();
}

const DEFAULTS = queryClient.getDefaultOptions().queries;
beforeAll(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.setDefaultOptions({ queries: { ...DEFAULTS, retry: false } });
});
afterAll(() => queryClient.setDefaultOptions({ queries: DEFAULTS }));
beforeEach(() => {
  queryClient.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    return new Response(JSON.stringify(answer(String(input))), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the rent now, after an increase", () => {
  it("on the Leases page", async () => {
    await mount((await import("../../client/src/pages/leases")).default);
    const row = byId(`renew-lease-${ID}`)!.closest("tr")!;
    expect(row.textContent).toContain("$5,500");
    expect(row.textContent).not.toContain("$5,000");
  }, 60_000);

  it("in the Rent roll's lease picker and as the payment hint", async () => {
    await mount((await import("../../client/src/pages/rent-roll")).default);
    await vi.waitFor(async () => { await flush(); expect(byId("button-open-ledger-c1")).not.toBeNull(); }, { timeout: 5_000 });
    await act(async () => { byId("button-open-ledger-c1")!.click(); });
    await flush();
    expect(byId("select-ledger-lease")!.textContent).toContain("1 Test Rd · $5,500.00/mo");
    expect((byId("input-payment-amount") as HTMLInputElement).placeholder).toBe("5500.00");
  }, 60_000);

  it("on the property's card", async () => {
    await mount((await import("../../client/src/pages/properties")).default);
    await vi.waitFor(async () => { await flush(); expect(document.body.textContent).toContain("/mo"); }, { timeout: 5_000 });
    expect(document.body.textContent).toContain("Rent $5,500/mo");
  }, 60_000);
});
