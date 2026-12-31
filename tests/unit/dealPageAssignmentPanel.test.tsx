// @vitest-environment jsdom
/**
 * The deal page hands its assignment panel the two facts the panel cannot read
 * itself: whether the deal is closed, and what the parcel is marked. The real
 * page and the real panel run; only the network and panels off the subject are
 * faked. The panel's own states are in `assignmentPanel.test.tsx`.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: () => {} }), toast: () => {} }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isLoading: false }) }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (key: string) => key }));
vi.mock("@/hooks/use-organization", () => ({ useOrganization: () => ({ data: { id: 1, onboardingData: { businessType: "residential_wholesaler" } } }) }));
const none = vi.hoisted(() => () => null);
vi.mock("@/components/deals/DealNextAction", () => ({ DealNextAction: none }));
vi.mock("@/components/deals/DealPurchaseAgreementSection", () => ({ DealPurchaseAgreementSection: none }));
vi.mock("@/components/deals/SellerFollowUpsPanel", () => ({ SellerFollowUpsPanel: none }));
vi.mock("@/components/deals/CmaPanel", () => ({ CmaPanel: none }));
vi.mock("@/components/deals/AgencyDisclosurePanel", () => ({ AgencyDisclosurePanel: none }));
vi.mock("@/components/deals/FraudCheckPanel", () => ({ FraudCheckPanel: none }));
vi.mock("@/components/documents-panel", () => ({ DocumentsPanel: none }));
vi.mock("@/components/custom-fields", () => ({ CustomFieldValuesEditor: none }));
vi.mock("@/components/deal-calculator", () => ({ DealCalculator: none }));
vi.mock("@/components/activity-timeline", () => ({ ActivityTimeline: none }));
vi.mock("@/components/carry-note-dialog", () => ({ CarryNoteDialog: none }));
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { DealDetailContent } from "../../client/src/components/deal-detail-content";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const signed = { id: 3, dealId: 41, status: "signed", endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, contractDate: "2026-12-01", generatedDocumentId: null };
let root: Root;
let container: HTMLDivElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  vi.stubGlobal("fetch", async (url: string) =>
    String(url).endsWith("/api/deals/41/assignments") ? new Response(JSON.stringify([signed])) : new Response(JSON.stringify({ message: "off the subject" }), { status: 500 }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

async function openDocuments(status: string, parcel: string) {
  const deal = { id: 41, organizationId: 1, type: "acquisition", status, propertyId: 7, offerAmount: "5000", createdAt: "2026-12-01T00:00:00Z", property: { id: 7, status: parcel } };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async () => { throw new Error("off the subject"); } }, mutations: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider><DealDetailContent deal={deal as never} /></TooltipProvider></QueryClientProvider>));
  await settle();
  const documents = container.querySelector<HTMLElement>('[data-testid="tab-deal-documents"]')!;
  await act(async () => { documents.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await settle();
}
const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`);

it("a closed, assigned deal says who took it and offers no cancel", async () => {
  await openDocuments("closed", "prospect");
  expect(byId("assignment-closed-outcome")?.textContent).toBe("Assigned to Cash Buyer LLC; you did not take title.");
  expect(byId("button-cancel-assignment")).toBeNull();
});

it("an open deal with a signed assignment offers the cancel and claims no outcome", async () => {
  await openDocuments("in_escrow", "under_contract");
  expect(byId("button-cancel-assignment")).not.toBeNull();
  expect(byId("assignment-closed-outcome")).toBeNull();
});
