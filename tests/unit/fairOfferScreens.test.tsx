// @vitest-environment jsdom
/**
 * The two screens where the 2026-12-23 negotiation rule is used (founder
 * decision): the target profit a customer sets, and the script on a deal.
 * The real components run; the network and the panels off the subject are faked.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/queryClient", async (original) => ({ ...(await original<object>()), apiRequest: h.api }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isLoading: false }) }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (key: string) => key }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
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
import UnderwritingSettingsPage from "../../client/src/pages/settings/underwriting";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
async function mount(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>{ui}</TooltipProvider></QueryClientProvider>));
  await settle();
}
const byId = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const sent = (method: string) => h.api.mock.calls.filter(([m]) => m === method).map(([, url, body]) => [url, body]);

beforeEach(() => {
  h.api.mockReset();
  h.toast.mockReset();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ message: "off the subject" }), { status: 500 }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

describe("Settings > Underwriting: target profit", () => {
  const terms = { apr: 9.9, termMonths: 120, downPaymentPct: 20, balloon: false };
  const type = async (value: string) => {
    const input = byId<HTMLInputElement>("underwriting-target-profit")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("says 25% is a starting figure, and saves only the profit", async () => {
    h.api.mockImplementation(async () => new Response(JSON.stringify({ ownerFinance: terms, isCustomised: false, suggested: terms, targetProfit: { pct: 25, source: "platform_default" } })));
    await mount(<UnderwritingSettingsPage />);
    expect(byId("target-profit-card")!.textContent).toContain("25% is a starting figure");
    await type("18");
    await act(async () => byId("target-profit-save")!.click());
    await settle();
    expect(sent("PATCH")).toEqual([["/api/me/underwriting-defaults", { targetProfitPct: 18 }]]);
  });

  it("won't save a figure that isn't one", async () => {
    h.api.mockImplementation(async () => new Response(JSON.stringify({ ownerFinance: terms, isCustomised: true, suggested: terms, targetProfit: { pct: 18, source: "org_rule" } })));
    await mount(<UnderwritingSettingsPage />);
    expect(byId("target-profit-card")!.textContent).not.toContain("starting figure");
    for (const bad of ["", "120", "-5"]) {
      await type(bad);
      expect(byId<HTMLButtonElement>("target-profit-save")!.disabled, bad).toBe(true);
    }
  });
});

/** The blind-offer wizard links here since 2026-12-30, so the page has to work. */
describe("Settings > Underwriting: owner-finance terms", () => {
  const terms = { apr: 9.9, termMonths: 120, downPaymentPct: 20, balloon: false };
  const serve = (isCustomised: boolean) =>
    h.api.mockImplementation(async () => new Response(JSON.stringify({ ownerFinance: terms, isCustomised, suggested: terms, targetProfit: { pct: 25, source: "platform_default" } })));
  const type = (id: string, value: string) => act(async () => {
    const input = byId<HTMLInputElement>(id)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = () => byId<HTMLButtonElement>("underwriting-save")!;

  it("suggested terms say they aren't in use, and can be saved as they are", async () => {
    serve(false);
    await mount(<UnderwritingSettingsPage />);
    expect(byId("underwriting-defaults-card")!.textContent).toContain("Nothing saved yet, so the blind-offer wizard uses 9% interest over 84 months");
    expect(save().disabled).toBe(false);
    await act(async () => save().click());
    await settle();
    expect(sent("PATCH")).toEqual([["/api/me/underwriting-defaults", { ownerFinance: terms }]]);
  });

  it("a cleared rate is not 0%, and 0% can still be typed", async () => {
    serve(true);
    await mount(<UnderwritingSettingsPage />);
    expect(save().disabled).toBe(true);
    for (const [id, bad] of [["underwriting-apr", ""], ["underwriting-term", "6"], ["underwriting-term", "120.5"], ["underwriting-down", "101"]]) {
      await type(id, bad);
      expect(save().disabled, `${id} ${bad}`).toBe(true);
      expect(byId("underwriting-invalid"), `${id} ${bad}`).not.toBeNull();
      await act(async () => byId("underwriting-reset")!.click());
      expect(byId("underwriting-invalid")).toBeNull();
    }
    await type("underwriting-apr", "0");
    await act(async () => save().click());
    await settle();
    expect(sent("PATCH")).toEqual([["/api/me/underwriting-defaults", { ownerFinance: { ...terms, apr: 0 } }]]);
  });

  it("names every box, says a balloon is interest only, and says when it can't load or save", async () => {
    serve(true);
    await mount(<UnderwritingSettingsPage />);
    const ids = [...container.querySelectorAll('[data-testid="underwriting-defaults-card"] input, [role="switch"]')].map((el) => el.id);
    expect(ids).toEqual(["uw-apr", "uw-term", "uw-down", "uw-balloon"]);
    for (const id of ids) expect(container.querySelector(`label[for="${id}"]`), id).not.toBeNull();
    await act(async () => byId("underwriting-balloon")!.click());
    expect(container.textContent).toContain("each payment covers interest only, and the whole loan comes due");
    expect(container.textContent).toContain("Interest only, balloon at term end");
    h.api.mockImplementation(async (method: string) => { if (method === "PATCH") throw new Error("offline"); return new Response("{}"); });
    await act(async () => save().click());
    await settle();
    expect(JSON.stringify(h.toast.mock.calls)).toContain("Couldn't save defaults");
    await act(async () => root.unmount());
    root = createRoot(container);
    h.api.mockImplementation(async () => { throw new Error("offline"); });
    await mount(<UnderwritingSettingsPage />);
    expect(byId("underwriting-save")).toBeNull();
    expect(container.textContent).toMatch(/your underwriting defaults/);
  });
});

describe("the negotiation script on a deal", () => {
  const deal = { id: 41, organizationId: 1, type: "acquisition", status: "negotiating", propertyId: 7, offerAmount: "5000", property: { assessedValue: "9000" }, createdAt: "2026-12-01T00:00:00Z" };
  const ask = async () => {
    const button = document.querySelector<HTMLElement>('[aria-label="Generate AI negotiation script"]');
    if (!button) {
      const details = byId("tab-deal-details")!;
      await act(async () => { details.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
      await settle();
    }
    await act(async () => document.querySelector<HTMLElement>('[aria-label="Generate AI negotiation script"]')!.click());
    await settle();
  };

  it("is asked for with the customer's offer and nothing about the seller, and comes with the patience line", async () => {
    h.api.mockImplementation(async () => new Response(JSON.stringify({ script: "Hello, I'd like to buy your land.", advice: null })));
    await mount(<DealDetailContent deal={deal as never} />);
    await ask();
    expect(sent("POST")).toEqual([["/api/ai/negotiation/script", { offerAmount: "5000" }]]);
    expect(document.body.textContent).toContain("Hello, I'd like to buy your land.");
    expect(byId("negotiation-patience")!.textContent).toContain("give them time to get advice");
  });

  it("needs an offer on the deal", async () => {
    await mount(<DealDetailContent deal={{ ...deal, offerAmount: null } as never} />);
    await ask();
    expect(sent("POST")).toEqual([]);
    expect(JSON.stringify(h.toast.mock.calls)).toContain("Add an offer amount to this deal first");
  });
});
