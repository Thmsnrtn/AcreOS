// @vitest-environment jsdom
/**
 * The deal page's way from a closed sale to the buyer's loan.
 *
 * The screen used to say "Everything is pre-filled" over the investor's own
 * purchase analysis (or $0 down, 0%, 120 months), so a $20,000 sale on $2,000
 * down at 9% offered the buyer $2,500.00 or $166.67 a month instead of
 * $228.02. It also asked for no buyer and no late fee. The real deal body,
 * dialog, fields and mutation run; only the network, the lead picker and the
 * panels off the subject are faked.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn(), carried: null as unknown }));
vi.mock("@/lib/queryClient", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), apiRequest: h.api }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isLoading: false }) }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (key: string) => key }));
vi.mock("@/components/record-pickers", () => ({
  LeadCombobox: ({ value, onChange, onClear, id }: { value: number | null; onChange: (id: number) => void; onClear: () => void; id: string }) => (
    <>
      <button id={id} data-testid="buyer" onClick={() => onChange(77)}>{String(value)}</button>
      <button data-testid="no-buyer" onClick={onClear}>none</button>
    </>
  ),
}));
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
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { DealDetailContent } from "../../client/src/components/deal-detail-content";
import { getQueryFn } from "../../client/src/lib/queryClient";
import { mapDealToNoteFields } from "../../server/routes-notes";

// The mapper lives in the route file; nothing here may reach a database.
vi.mock("../../server/db", () => ({ db: {}, pool: {}, withTransaction: async () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const sale = {
  id: 41, organizationId: 1, type: "disposition", status: "closed", propertyId: 7, offerAmount: "19000", acceptedAmount: "20000",
  closingDate: "2026-11-30T12:00:00Z", createdAt: "2026-11-01T00:00:00Z",
  analysisResults: { downPayment: 5000, interestRate: 0, holdingPeriodMonths: 6 },
  property: { id: 7, sellerId: 11, buyerId: null as number | null },
};
let root: Root;
let container: HTMLDivElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const click = async (id: string) => { await act(async () => $(id)!.click()); await settle(); };
const field = (name: string) => $<HTMLInputElement>(`input-carry-${name}`)!;
const type = (name: string, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(name), value);
    field(name).dispatchEvent(new Event("input", { bubbles: true }));
  });
const helpOf = (name: string) => document.getElementById(field(name).getAttribute("aria-describedby") ?? "")?.textContent ?? "";

const show = async (over: Record<string, unknown> = {}) => {
  // 2026-12-31: the loan link is read by the app's own query function now, so this client has it too.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) }, mutations: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider><DealDetailContent deal={{ ...sale, ...over } as never} /></TooltipProvider></QueryClientProvider>));
  await settle();
  await act(async () => { $("tab-deal-details")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await settle();
};

beforeEach(() => {
  h.carried = null;
  h.toast.mockReset();
  h.api.mockReset().mockImplementation(async () => new Response(JSON.stringify({ note: { id: 9 } })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  vi.stubGlobal("fetch", async (url: string) =>
    String(url).includes("/api/notes/from-deal/") ? new Response(JSON.stringify({ note: h.carried })) : new Response(JSON.stringify({ message: "off the subject" }), { status: 500 }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("is offered on a closed sale, not on a purchase and not before the close", async () => {
  await show();
  expect($("button-carry-note")).not.toBeNull();
  await show({ type: "acquisition" });
  expect($("button-carry-note")).toBeNull();
  await show({ status: "in_escrow" });
  expect($("button-carry-note")).toBeNull();
});

it("still links the note a purchase was carried into before", async () => {
  h.carried = { id: 9 };
  await show({ type: "acquisition" });
  expect($("link-originated-note")).not.toBeNull();
  expect($("button-carry-note")).toBeNull();
});

it("starts with the price and first payment date only, never the investor's own purchase figures", async () => {
  await show();
  await click("button-carry-note");
  expect(field("sale-price").value).toBe("20000");
  expect(field("first-payment").value).toBe("2026-12-30");
  for (const name of ["down-payment", "interest-rate", "term-months", "late-fee", "grace-days"]) expect(field(name).value, name).toBe("");
  expect($("text-carry-payment")!.textContent).toBe("Enter the terms to see it");
  expect(document.body.textContent).not.toMatch(/everything is pre-filled|re-keying/i);
});

it("does not send until the three terms are given, and says what each needs", async () => {
  await show();
  await click("button-carry-note");
  expect(helpOf("down-payment")).toBe("");
  await click("button-carry-confirm");
  expect(h.api).not.toHaveBeenCalled();
  expect(helpOf("down-payment")).toContain("Type 0 if there was none");
  expect(helpOf("interest-rate")).toContain("from 0 to 100");
  expect(helpOf("term-months")).toContain("whole months");
  await type("down-payment", "20000");
  expect(helpOf("down-payment")).toContain("less than the sale price");
  await type("down-payment", "2000");
  await type("interest-rate", "9");
  await type("term-months", "120");
  await type("late-fee", "ten");
  await click("button-carry-confirm");
  expect(h.api, "a late fee that is not an amount").not.toHaveBeenCalled();
});

it("shows the payment the server will store, then sends the terms, the buyer and the late fee", async () => {
  await show();
  await click("button-carry-note");
  await type("down-payment", "$2,000");
  await type("interest-rate", "9");
  await type("term-months", "120");
  await type("late-fee", "35");
  await type("grace-days", "10");
  await click("buyer");
  expect($("text-carry-financed")!.textContent).toBe("$18,000.00");
  expect($("text-carry-payment")!.textContent).toBe("$228.02");
  await click("button-carry-confirm");
  const body = { salePrice: 20000, downPayment: 2000, interestRate: 9, termMonths: 120, firstPaymentDate: "2026-12-30", borrowerId: 77, lateFee: 35, gracePeriodDays: 10 };
  expect(h.api.mock.calls).toEqual([["POST", "/api/notes/from-deal/41", body]]);
  expect(mapDealToNoteFields(sale, body).monthlyPayment).toBe("228.02");
});

it("a typed 0% and $0 down are allowed, and what is left blank is sent as none", async () => {
  await show();
  await click("button-carry-note");
  await type("down-payment", "0");
  await type("interest-rate", "0");
  await type("term-months", "120");
  expect($("text-carry-payment")!.textContent).toBe("$166.67");
  await click("button-carry-confirm");
  expect(h.api.mock.calls[0][2]).toMatchObject({ downPayment: 0, interestRate: 0, termMonths: 120, borrowerId: null, lateFee: 0, gracePeriodDays: null });
});

it("starts from the buyer the property records, never its seller", async () => {
  await show();
  await click("button-carry-note");
  expect($("buyer")!.textContent).toBe("null");
  await click("button-carry-cancel");
  await show({ property: { ...sale.property, buyerId: 23 } });
  await click("button-carry-note");
  expect($("buyer")!.textContent).toBe("23");
});
