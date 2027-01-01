// @vitest-environment jsdom
/**
 * The deal page's way through a refused close. A buyer who closes without a
 * title company can never honestly tick "open a title order", so the page
 * offers to close with the items open instead. The real deal body, dialog and
 * mutation run; only the network and the panels off the subject are faked.
 * What the server records is in `closingGateHoldsEveryClose.realdb.test.ts`.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn(), pick: (_: string) => {} }));
vi.mock("@/lib/queryClient", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), apiRequest: h.api }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isLoading: false }) }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (key: string) => key }));
// Radix's select needs layout jsdom does not have; the page's own handler is what is under test.
vi.mock("@/components/ui/select", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (v: string) => void; children?: React.ReactNode }) => {
      if (value === "in_escrow" || value === "closed") h.pick = onValueChange!;
      return <div>{children}</div>;
    },
    SelectTrigger: Pass, SelectValue: () => null, SelectContent: () => null, SelectItem: () => null,
  };
});
const none = vi.hoisted(() => () => null);
vi.mock("@/components/deals/DealNextAction", () => ({ DealNextAction: none }));
vi.mock("@/components/deals/AssignmentPanel", () => ({ AssignmentPanel: none }));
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
const deal = { id: 41, organizationId: 1, type: "acquisition", status: "in_escrow", propertyId: 7, offerAmount: "5000", createdAt: "2026-12-01T00:00:00Z" };
// More items than fit on a screen, with the critical ones in the middle and at the end.
const items = Array.from({ length: 22 }, (_, i) => ({ id: `i${i}`, title: `Step ${i}`, required: true, documentRequired: false, phase: "pre_closing", critical: i === 9 || i === 21 }));
let gate: { canAdvance: boolean; incompleteItems: typeof items };
let root: Root;
let container: HTMLDivElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const button = (name: string) => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === name)!;

beforeEach(async () => {
  gate = { canAdvance: false, incompleteItems: items };
  h.toast.mockReset();
  h.api.mockReset().mockImplementation(async () => new Response(JSON.stringify({ ...deal, status: "closed" })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  vi.stubGlobal("fetch", async (url: string) =>
    String(url).includes("/stage-gate") ? new Response(JSON.stringify(gate)) : new Response(JSON.stringify({ message: "off the subject" }), { status: 500 }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async () => { throw new Error("off the subject"); } }, mutations: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider><DealDetailContent deal={deal as never} /></TooltipProvider></QueryClientProvider>));
  await settle();
  const details = container.querySelector<HTMLElement>('[data-testid="tab-deal-details"]')!;
  await act(async () => { details.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await settle();
  h.toast.mockClear(); // a faked-out panel may have reported its own failed read
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const priceDialog = () => document.querySelector<HTMLElement>('[data-testid="dialog-stage-details"]');
/** Past the list of open items: the price dialog, confirmed as it stands. */
const closeWithOpen = async () => {
  await act(async () => button("Close with these open").click());
  await settle();
  expect(h.api, "the price is asked for before anything is sent").not.toHaveBeenCalled();
  await act(async () => priceDialog()!.querySelector<HTMLElement>('[data-testid="button-confirm-stage-details"]')!.click());
  await settle();
};
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const pick = async (stage: string) => { await act(async () => h.pick(stage)); await settle(); };

it("a refused close lists every open item, critical ones first and marked, and says they stay open", async () => {
  await pick("closed");
  const rows = [...dialog()!.querySelectorAll("li")].map((li) => [...li.children].map((c) => c.textContent));
  expect(rows).toHaveLength(22);
  expect(rows.slice(0, 3)).toEqual([["Step 9", "Critical"], ["Step 21", "Critical"], ["Step 0"]]);
  expect(rows.filter((r) => r.length > 1)).toHaveLength(2);
  expect(new Set(rows.map((r) => r[0]))).toEqual(new Set(items.map((i) => i.title)));
  const list = dialog()!.querySelector("ul")!;
  expect(list.className).toContain("overflow-y-auto");
  expect(list.tabIndex, "a list that scrolls must be reachable by keyboard").toBe(0);
  expect(dialog()!.textContent).toContain("22 required closing items still open");
  expect(dialog()!.textContent).toContain("These items will stay open on it");
  expect(h.api, "nothing is sent until the operator says so").not.toHaveBeenCalled();
});

it("Go back changes nothing", async () => {
  await pick("closed");
  await act(async () => button("Go back").click());
  await settle();
  expect(dialog()).toBeNull();
  expect(h.api).not.toHaveBeenCalled();
  expect(h.toast).not.toHaveBeenCalled();
});

it("Close with these open asks for the price, sends it with the override and ticks nothing", async () => {
  await pick("closed");
  await closeWithOpen();
  // One request: no checklist item is touched, and the price and date go with the close.
  expect(h.api.mock.calls).toEqual([["PATCH", "/api/deals/41/stage", { stage: "closed", force: true, details: { id: 41, acceptedAmount: "5000.00", closingDate: today() } }]]);
  expect(priceDialog()).toBeNull();
  expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Deal closed", description: expect.stringContaining("22 closing items stayed open") }));
});

it("a close the server still refuses is shown in the server's words", async () => {
  const { throwIfResNotOk } = await vi.importActual<typeof import("../../client/src/lib/queryClient")>("@/lib/queryClient");
  h.api.mockImplementation(async () => {
    const res = new Response(JSON.stringify({ message: "Your access is read-only." }), { status: 403 });
    await throwIfResNotOk(res);
    return res;
  });
  await pick("closed");
  await closeWithOpen();
  expect(h.toast.mock.lastCall![0]).toMatchObject({ title: "Deal not closed", description: "Your access is read-only.", variant: "destructive" });
});

it("an earlier stage held by the gate is not offered the override", async () => {
  await pick("accepted");
  expect(dialog()).toBeNull();
  expect(h.api).not.toHaveBeenCalled();
  expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn't advance stage" }));
});

it("a close with nothing open goes straight through, without the override", async () => {
  gate = { canAdvance: true, incompleteItems: [] };
  await pick("closed");
  expect(dialog()).toBeNull();
  await act(async () => priceDialog()!.querySelector<HTMLElement>('[data-testid="button-confirm-stage-details"]')!.click());
  await settle();
  expect(h.api.mock.calls).toEqual([["PUT", "/api/deals/41", expect.objectContaining({ status: "closed", acceptedAmount: "5000.00" })]]);
});

it("a plain close the server refuses says why, and keeps what was typed", async () => {
  const { throwIfResNotOk } = await vi.importActual<typeof import("../../client/src/lib/queryClient")>("@/lib/queryClient");
  h.api.mockImplementation(async () => {
    const res = new Response(JSON.stringify({ message: "Deal #41 can't be closed yet. Still to do: Step 3." }), { status: 400 });
    await throwIfResNotOk(res);
    return res;
  });
  gate = { canAdvance: true, incompleteItems: [] };
  await pick("closed");
  await act(async () => priceDialog()!.querySelector<HTMLElement>('[data-testid="button-confirm-stage-details"]')!.click());
  await settle();
  expect(h.toast.mock.lastCall![0]).toMatchObject({ description: "Deal #41 can't be closed yet. Still to do: Step 3." });
  expect(priceDialog()).not.toBeNull();
});

it("leaving the price dialog closes nothing, and the next close with nothing open is not forced", async () => {
  await pick("closed");
  await act(async () => button("Close with these open").click());
  await settle();
  await act(async () => [...priceDialog()!.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click());
  await settle();
  expect(h.api).not.toHaveBeenCalled();
  gate = { canAdvance: true, incompleteItems: [] };
  await pick("closed");
  await act(async () => priceDialog()!.querySelector<HTMLElement>('[data-testid="button-confirm-stage-details"]')!.click());
  await settle();
  expect(h.api.mock.calls.map((c) => c[0])).toEqual(["PUT"]);
});

// Cancelling can't be undone and ends the deal's signing links (dealCalledOffEndsItsSigning.realdb.test.ts).
it("cancelling says what goes with it, and nothing is sent until it is confirmed", async () => {
  gate = { canAdvance: true, incompleteItems: [] };
  await pick("cancelled");
  expect(dialog()!.textContent).toContain("Any document still out for signature is withdrawn, so its signing links stop working.");
  expect(dialog()!.textContent).toContain("A cancelled deal can't be moved back to another stage.");
  expect(h.api).not.toHaveBeenCalled();
  await act(async () => button("Keep the deal").click());
  await settle();
  expect([dialog(), h.api.mock.calls.length]).toEqual([null, 0]);
  await pick("cancelled");
  await act(async () => button("Cancel the deal").click());
  await settle();
  expect(h.api.mock.calls).toEqual([["PUT", "/api/deals/41", expect.objectContaining({ status: "cancelled" })]]);
  expect(dialog()).toBeNull();
});
