// @vitest-environment jsdom
/**
 * The double-close page can correct a record, and says when its net is only
 * the figure before the funder's fee. Renders the real page and dialog.
 *
 * Before this the detail page could change nothing but the status, and an
 * unrecorded funder fee was counted as $0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({ dealId: null as string | null, paths: [] as string[] }));

vi.mock("wouter", () => ({
  useRoute: () => (h.dealId ? [true, { id: h.dealId }] : [false, null]),
  useLocation: () => ["/", (p: string) => h.paths.push(p)],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) }));
vi.mock("../../client/src/components/property-combobox", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  PropertyCombobox: (p: any) =>
    React.createElement("button", { type: "button", id: p.id, "aria-label": p["aria-label"], onClick: () => p.onChange(7, { id: 7 }) }, p.value ? `property ${p.value}` : p.placeholder),
}));

import DoubleClosePage from "../../client/src/pages/double-close";
import { queryClient } from "../../client/src/lib/queryClient";

const DEAL = {
  id: "d1", propertyId: null as number | null, reason: "state_restriction", aSellerName: "Ann", aSidePurchasePriceCents: 1_000_000,
  aSideContractDate: null as string | null, aSideClosingDate: null as string | null, aSideTitleCompany: null as string | null,
  bcBuyerName: null as string | null, bcSidePurchasePriceCents: 2_500_000 as number | null, bcSideContractDate: null as string | null, bcSideClosingDate: null as string | null, bcSideTitleCompany: null as string | null,
  transactionalFunderName: null as string | null, transactionalFunderFeeCents: null as number | null, transactionalFunderRateBps: null as number | null,
  status: "planned", state: "OK", notes: null as string | null,
};
let deal: typeof DEAL;
let saveStatus = 200;
let container: HTMLDivElement;
let root: Root;
const writes: Array<{ method: string; url: string; body: any }> = [];
const realFetch = globalThis.fetch;

const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const byId = (id: string) => document.getElementById(id) as HTMLInputElement;
const text = () => container.textContent ?? "";
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
}
async function click(el: HTMLElement | null) {
  expect(el, "control to click").not.toBeNull();
  act(() => el!.click());
  await settle();
}
function type(id: string, value: string) {
  const el = byId(id);
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function open() {
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(DoubleClosePage)));
  });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.dealId = "d1";
  h.paths = [];
  deal = { ...DEAL };
  saveStatus = 200;
  writes.length = 0;
  queryClient.clear();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (m: string) => ({ matches: false, media: m, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.fetch = vi.fn(async (url: any, init?: RequestInit) => {
    const u = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method !== "GET") {
      const body = JSON.parse(String(init?.body));
      writes.push({ method, url: u, body });
      if (saveStatus !== 200) return json({ message: "Property not found" }, saveStatus);
      deal = { ...deal, ...body, id: "d1" };
      return json({ deal });
    }
    if (/\/api\/properties\/7$/.test(u)) return json({ id: 7, address: "9 Main St", apn: "11-22", sizeAcres: "5", county: "Apache", state: "AZ", status: "owned" });
    if (/\/api\/double-close\/d1$/.test(u)) return json({ deal });
    return json({ deals: [deal] });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
});

describe("editing a double-close", () => {
  it("saves property, dates, title companies and funder terms, and the page shows them", async () => {
    await open();
    expect(text()).toContain("(buyer TBD)");
    expect(q("double-close-property")!.textContent).toBe("Property: not linked");
    await click(q("edit-double-close"));
    expect(byId("dc-aseller").value).toBe("Ann");
    expect(byId("dc-aprice").value).toBe("10000");
    await click(byId("dc-property"));
    type("dc-bcbuyer", "Cee");
    type("dc-acontract", "2026-12-01");
    type("dc-aclosing", "2026-12-28");
    type("dc-atitle", "First Title");
    type("dc-bcclosing", "2026-12-28");
    type("dc-bctitle", "Second Title");
    type("dc-funder", "Funder Co");
    type("dc-fee", "$1,250.50");
    type("dc-rate", "1.5");
    await click(q("double-close-save"));

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      method: "PATCH",
      url: "/api/double-close/d1",
      body: {
        propertyId: 7, reason: "state_restriction", state: "OK", aSellerName: "Ann", aSidePurchasePriceCents: 1_000_000,
        aSideContractDate: "2026-12-01", aSideClosingDate: "2026-12-28", aSideTitleCompany: "First Title",
        bcBuyerName: "Cee", bcSidePurchasePriceCents: 2_500_000, bcSideContractDate: null, bcSideClosingDate: "2026-12-28", bcSideTitleCompany: "Second Title",
        transactionalFunderName: "Funder Co", transactionalFunderFeeCents: 125_050, transactionalFunderRateBps: 150,
      },
    });
    expect(q("double-close-form")).toBeNull();
    expect(text()).toContain("Ann → Cee");
    expect(text()).toContain("Dec 28, 2026"); // the day typed, in any time zone
    expect(text()).toContain("First Title");
    await settle(); // the page now reads the property it was linked to
    expect(q("double-close-property")!.textContent).toContain("9 Main St");
  });

  it("a figure it can't read is refused, and a server refusal keeps the form open with the reason", async () => {
    await open();
    await click(q("edit-double-close"));
    type("dc-bcprice", "25k");
    await click(q("double-close-save"));
    expect(q("double-close-form-error")!.textContent).toMatch(/B-C price is not a dollar amount/);
    expect(writes).toEqual([]);
    type("dc-bcprice", "25000");
    saveStatus = 404;
    await click(q("double-close-save"));
    expect(q("double-close-form-error")!.textContent).toContain("Property not found");
  });

  it("creating uses the same form and opens the new record", async () => {
    h.dealId = null;
    await open();
    await click(q("add-double-close"));
    type("dc-aseller", "Bob");
    type("dc-aprice", "12,000");
    await click(q("double-close-save"));
    expect(writes[0]).toMatchObject({ method: "POST", url: "/api/double-close", body: { aSellerName: "Bob", aSidePurchasePriceCents: 1_200_000, transactionalFunderFeeCents: null } });
    expect(h.paths).toEqual(["/double-close/d1"]);
  });
});

describe("the net", () => {
  it("with no fee recorded it is labelled 'before funder fee', on the detail and in both lists", async () => {
    await open();
    expect(text()).toContain("Net before funder fee$15,000");
    expect(text()).not.toContain("Net to wholesaler");
    expect(q("double-close-fee-unknown")).not.toBeNull();

    h.dealId = null;
    await open();
    expect(q("card-double-close-d1")!.textContent).toContain("$15,000before funder fee");
    expect(container.querySelector("tbody")!.textContent).toContain("$15,000before funder fee");
  });

  it("with a fee recorded, 0 included, it is the net", async () => {
    deal.transactionalFunderFeeCents = 50_000;
    await open();
    expect(text()).toContain("Net to wholesaler$14,500");
    expect(q("double-close-fee-unknown")).toBeNull();
    deal.transactionalFunderFeeCents = 0;
    await act(async () => { await queryClient.invalidateQueries(); });
    await settle();
    expect(text()).toContain("Net to wholesaler$15,000");
  });
});
