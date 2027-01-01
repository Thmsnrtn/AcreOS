// @vitest-environment jsdom
/**
 * What the customer is asked, and what is sent, when a deal is accepted or
 * closed — through the rendered screens, in a US time zone.
 *
 * Before: the deal page, the board and the bulk move all sent the stage alone,
 * and no screen could edit an agreed price, so deals closed at no price and
 * Closed value read $0. The closing date was formatted in local time, so it
 * showed a day early west of UTC and slid a day with each edit.
 *
 * The price is asked for, not required: a blank goes through (whether it must
 * be there is an open founder decision).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_TZ = vi.hoisted(() => {
  const original = process.env.TZ;
  process.env.TZ = "America/Chicago";
  return original;
});
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Radix's Select needs layout jsdom does not have; its options become buttons.
vi.mock("@/components/ui/select", async () => {
  const R = await import("react");
  const Ctx = R.createContext<(value: string) => void>(() => undefined);
  const Pass = ({ children }: { children?: React.ReactNode }) => R.createElement(R.Fragment, null, children);
  return {
    Select: ({ children, onValueChange }: { children?: React.ReactNode; onValueChange?: (v: string) => void }) =>
      R.createElement(Ctx.Provider, { value: onValueChange ?? (() => undefined) }, children),
    SelectTrigger: ({ children, ...rest }: { children?: React.ReactNode; "data-testid"?: string }) =>
      R.createElement("div", { "data-testid": rest["data-testid"] }, children),
    SelectValue: Pass,
    SelectContent: Pass,
    SelectGroup: Pass,
    SelectLabel: Pass,
    SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => {
      const pick = R.useContext(Ctx);
      return R.createElement("button", { type: "button", "data-option": value, onClick: () => pick(value) }, children);
    },
  };
});
const toast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast: (...a: unknown[]) => toast(...a) }));

// The gesture is SwipeableCard's own subject; here its action is a button.
vi.mock("@/components/mobile/SwipeableCard", () => ({
  SwipeableCard: ({ children, leftAction }: { children: React.ReactNode; leftAction?: { label: string; onAction: () => void } }) => (
    <div>{leftAction && <button type="button" data-testid="swipe-left-action" onClick={leftAction.onAction}>{leftAction.label}</button>}{children}</div>
  ),
}));
vi.mock("@/components/ContentReveal", () => ({ ContentReveal: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" }, isLoading: false, isAuthenticated: true, logout: vi.fn() }) }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { PaxRailProvider } from "@/contexts/pax-rail-context";
import DealsPage from "../../client/src/pages/deals";
import { DealDetailContent } from "../../client/src/components/deal-detail-content";
import { DealCalculator } from "../../client/src/components/deal-calculator";
import { StageDetailsDialog } from "../../client/src/components/deals/StageDetailsDialog";

type Call = { method: string; url: string; body: Record<string, unknown> | null };
const calls: Call[] = [];
let deals: Record<string, unknown>[] = [];
let totals: Record<string, number> = {};
let refuse: { status: number; body: unknown } | null = null;

const dealRow = (over: Record<string, unknown> = {}) => ({
  id: 41, organizationId: 1, propertyId: 9, type: "acquisition", status: "in_escrow",
  offerAmount: "15000.00", acceptedAmount: null, closingDate: null, offerDate: null,
  closingCosts: null, titleCompany: null, escrowNumber: null, notes: null, analysisResults: null,
  createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z", ...over,
});
const property = { id: 9, organizationId: 1, county: "Llano", state: "TX", apn: "1", sizeAcres: "10", purchasePrice: null, listPrice: null, marketValue: null, assessedValue: null };

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  // 10:30 pm on November 3 in Chicago; already November 4 in UTC.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-04T04:30:00.000Z") });
  calls.length = 0;
  refuse = null;
  toast.mockReset();
  deals = [dealRow()];
  totals = { totalDeals: 1, acquisitions: 1, dispositions: 0, totalPipelineValue: 0, openWithoutPriceCount: 0, closedValue: 0, closedWithoutPriceCount: 0, stalledCount: 0, warningCount: 0 };
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  Element.prototype.scrollIntoView ??= () => undefined;
  window.scrollTo = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method === "PUT" && refuse) return json(refuse.body, refuse.status);
    if (method === "PUT") return json({ ...deals[0], ...(init?.body ? JSON.parse(String(init.body)) : {}) });
    if (url.includes("/bulk-stage-update")) return json({ success: true, updated: deals.length, previousStates: [] });
    if (url.includes("/stage-gate")) return json({ canAdvance: true, incompleteItems: [] });
    if (url.includes("/api/deals/aggregates")) return json({ totals, stages: [] });
    if (url.startsWith("/api/deals?")) return json({ data: deals, total: deals.length, page: 1, pageSize: 25, totalPages: 1 });
    if (url.includes("/checklist") || url.includes("/from-deal/") || url.includes("/me")) return json(null);
    if (url.includes("/api/properties")) return json([property]);
    return json([]);
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, queryFn: async ({ queryKey }) => (await fetch(queryKey.join("/"))).json() },
      mutations: { retry: false },
    },
  });
  window.history.replaceState(null, "", "/deals");
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
const mount = async (node: React.ReactNode) => {
  await act(async () => root.render(<QueryClientProvider client={client}><PaxRailProvider><TooltipProvider>{node}</TooltipProvider></PaxRailProvider></QueryClientProvider>));
  await settle();
};
const q = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const must = <T extends HTMLElement>(id: string): T => {
  const el = q<T>(id);
  if (!el) throw new Error(`${id} is not on the screen`);
  return el;
};
const valueOf = (id: string) => must<HTMLInputElement>(id).value;
const click = async (el: HTMLElement) => { await act(async () => el.click()); await settle(); };
const type = async (id: string, value: string) => {
  await act(async () => {
    const input = must<HTMLInputElement>(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const option = (value: string, within: ParentNode = document) => {
  const el = within.querySelector<HTMLElement>(`[data-option="${value}"]`);
  if (!el) throw new Error(`no ${value} option`);
  return el;
};
const tab = async (id: string) => {
  const el = must(id);
  await act(async () => { el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); el.click(); });
  await settle();
};
const writes = () => calls.filter((c) => c.method !== "GET");
const detail = (over: Record<string, unknown> = {}) => <DealDetailContent deal={{ ...dealRow(over), property } as never} />;

describe("the deal page", () => {
  it("VACUITY: this process is west of UTC", () => {
    expect(new Date("2026-11-04T00:00:00.000Z").getDate()).toBe(3);
  });

  it("Closed asks for the price and date, starting from the offer and the customer's own today, and sends all three together", async () => {
    await mount(detail());
    await tab("tab-deal-details");
    await click(option("closed"));
    expect(writes()).toEqual([]);
    expect(valueOf("input-stage-price-41")).toBe("15000");
    expect(valueOf("input-stage-date-41")).toBe("2026-11-03");
    await type("input-stage-price-41", "$14,250.75");
    await click(must("button-confirm-stage-details"));
    expect(writes()).toEqual([
      { method: "PUT", url: "/api/deals/41", body: { status: "closed", acceptedAmount: "14250.75", closingDate: "2026-11-03T00:00:00.000Z" } },
    ]);
    expect(q("dialog-stage-details")).toBeNull();
  });

  it("Accepted asks for the price and not for a date", async () => {
    await mount(detail({ status: "negotiating" }));
    await tab("tab-deal-details");
    await click(option("accepted"));
    expect(q("input-stage-date-41")).toBeNull();
    await click(must("button-confirm-stage-details"));
    expect(writes().map((c) => c.body)).toEqual([{ status: "accepted", acceptedAmount: "15000.00" }]);
  });

  it("a deal can be closed with no price: it says so, and sends no price", async () => {
    await mount(detail({ offerAmount: null }));
    await tab("tab-deal-details");
    await click(option("closed"));
    expect(must("text-stage-no-price").textContent).toContain("You can go on without one");
    await click(must("button-confirm-stage-details"));
    expect(writes().map((c) => c.body)).toEqual([{ status: "closed", closingDate: "2026-11-03T00:00:00.000Z" }]);
  });

  it("text that is not a price is said to be so, and nothing is sent", async () => {
    await mount(detail());
    await tab("tab-deal-details");
    await click(option("closed"));
    await type("input-stage-price-41", "about ten");
    expect(must("stage-details-41").querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(must<HTMLButtonElement>("button-confirm-stage-details").disabled).toBe(true);
  });

  it("the Details tab edits the five figures, sending only what changed", async () => {
    await mount(detail({ closingDate: "2026-11-20T00:00:00.000Z" }));
    await tab("tab-deal-details");
    expect(valueOf("input-deal-closingDate")).toBe("2026-11-20");
    await type("input-deal-acceptedAmount", "14000");
    await type("input-deal-closingCosts", "0");
    await type("input-deal-titleCompany", " Hill Title ");
    await click(must("button-save-deal-terms"));
    expect(writes().map((c) => c.body)).toEqual([{ acceptedAmount: "14000.00", closingCosts: "0.00", titleCompany: "Hill Title" }]);
  });

  it("a picked closing date is saved as that day and offered again as that day", async () => {
    await mount(detail());
    await tab("tab-deal-details");
    await type("input-deal-closingDate", "2026-12-01");
    await click(must("button-save-deal-terms"));
    const sent = writes()[0].body?.closingDate as string;
    expect(sent).toBe("2026-12-01T00:00:00.000Z");
    await mount(detail({ closingDate: sent }));
    expect(valueOf("input-deal-closingDate")).toBe("2026-12-01");
  });

  it("a refused save keeps what was typed", async () => {
    refuse = { status: 409, body: { error: "CONFLICT", message: "This deal changed. Reload it.", statusCode: 409 } };
    await mount(detail());
    await tab("tab-deal-details");
    await type("input-deal-acceptedAmount", "14000");
    await click(must("button-save-deal-terms"));
    expect(valueOf("input-deal-acceptedAmount")).toBe("14000");
    expect(must<HTMLButtonElement>("button-save-deal-terms").disabled).toBe(false);
  });
});

describe("the Deals page", () => {
  const key = async (el: HTMLElement, k: string) => {
    await act(async () => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
  };

  it("a card dropped on Closed waits for the price, then sends it with the move", async () => {
    await mount(<DealsPage embedded />);
    const grip = must("drag-handle-deal-41");
    await key(grip, " ");
    for (let i = 0; i < 12 && !document.querySelector('[data-testid="column-closed"]')?.className.includes("ring"); i++) await key(must("drag-handle-deal-41"), "ArrowRight");
    await key(must("drag-handle-deal-41"), " ");
    await settle();
    expect(writes()).toEqual([]);
    expect(valueOf("input-stage-price-41")).toBe("15000");
    await click(must("button-confirm-stage-details"));
    expect(writes()).toMatchObject([{ method: "PUT", url: "/api/deals/41", body: { status: "closed", acceptedAmount: "15000.00", closingDate: "2026-11-03T00:00:00.000Z" } }]);
  });

  it("a bulk close asks for each deal's own price and sends them with the move", async () => {
    deals = [dealRow(), dealRow({ id: 42, offerAmount: null, acceptedAmount: "8000.00", closingDate: "2026-10-30T00:00:00.000Z" })];
    // Picking several deals is a phone-width control today (the list view).
    vi.stubGlobal("innerWidth", 390);
    await mount(<DealsPage embedded />);
    await click(must("button-view-list"));
    for (const box of [0, 1]) {
      await click(container.querySelectorAll<HTMLElement>('section [role="checkbox"]')[box]);
    }
    await click(option("closed", must("bulk-actions-toolbar-deals")));
    await click(must("button-bulk-update"));
    expect(writes()).toEqual([]);
    expect([valueOf("input-stage-price-41"), valueOf("input-stage-date-41")]).toEqual(["15000", "2026-11-03"]);
    expect([valueOf("input-stage-price-42"), valueOf("input-stage-date-42")]).toEqual(["8000", "2026-10-30"]);
    await click(must("button-confirm-stage-details"));
    expect(writes()[0]).toMatchObject({
      method: "POST", url: "/api/deals/bulk-stage-update",
      body: {
        ids: [41, 42], newStage: "closed", confirmed: true,
        details: [
          { id: 41, acceptedAmount: "15000.00", closingDate: "2026-11-03" },
          { id: 42, acceptedAmount: "8000.00", closingDate: "2026-10-30" },
        ],
      },
    });
  });

  it("a phone swipe that advances a deal to Closed asks for the price first", async () => {
    vi.stubGlobal("innerWidth", 390);
    await mount(<DealsPage embedded />);
    await click(must("button-view-list"));
    await click(must("swipe-left-action"));
    expect(writes()).toEqual([]);
    await click(must("button-confirm-stage-details"));
    expect(writes()).toMatchObject([{ method: "PUT", url: "/api/deals/41", body: { status: "closed", acceptedAmount: "15000.00", closingDate: "2026-11-03T00:00:00.000Z" } }]);
  });

  it("Closed value says how many closed deals have no price", async () => {
    totals = { ...totals, closedValue: 20000, closedWithoutPriceCount: 2 };
    await mount(<DealsPage embedded />);
    expect(must("text-closed-without-price").textContent).toContain("2");
  });

  it("Pipeline value says how many open deals have no price", async () => {
    totals = { ...totals, totalPipelineValue: 32000, openWithoutPriceCount: 3 };
    await mount(<DealsPage embedded />);
    expect(must("text-pipeline-without-price").textContent).toContain("3 deals with no price");
  });

  it("and says nothing when every close has one", async () => {
    totals = { ...totals, closedValue: 20000 };
    await mount(<DealsPage embedded />);
    expect(q("text-closed-without-price")).toBeNull();
    expect(q("text-pipeline-without-price")).toBeNull();
  });
});

describe("the dialog's starting figures", () => {
  const open = (over: Record<string, unknown>) =>
    mount(<StageDetailsDialog deals={[{ id: 5, label: "A", ...over }]} stage="closed" stageLabel="Closed" isPending={false} onConfirm={vi.fn()} onClose={vi.fn()} />);

  it("a price already agreed wins over the offer, and $0 is not a price", async () => {
    await open({ offerAmount: "15000", acceptedAmount: "0.00" });
    expect(valueOf("input-stage-price-5")).toBe("15000");
  });

  it("a planned closing date still ahead gives way to today", async () => {
    await open({ closingDate: "2026-12-24T00:00:00.000Z" });
    expect(valueOf("input-stage-date-5")).toBe("2026-11-03");
  });
});

describe("the ROI tab", () => {
  const amounts = () => Array.from(container.querySelectorAll<HTMLInputElement>("input")).map((i) => i.value);

  it("on a sale, the deal's price is the sale price and the cost is the property's", async () => {
    await mount(<DealCalculator deal={dealRow({ type: "disposition", acceptedAmount: "40000" }) as never} property={{ ...property, purchasePrice: "12500" } as never} />);
    expect(must<HTMLInputElement>("input-purchase-price").value).toBe("12500");
    expect(must<HTMLInputElement>("input-expected-sale-price").value).toBe("40000");
    expect(amounts()).toContain("12500");
  });

  it("on a sale of land with no recorded cost, it says so instead of using the sale price", async () => {
    await mount(<DealCalculator deal={dealRow({ type: "disposition", acceptedAmount: "40000" }) as never} property={property as never} />);
    expect(must<HTMLInputElement>("input-purchase-price").value).toBe("0");
    expect(q("text-no-purchase-price")).not.toBeNull();
  });

  it("on a purchase, the deal's price is still the cost", async () => {
    await mount(<DealCalculator deal={dealRow({ acceptedAmount: "9000" }) as never} property={{ ...property, listPrice: "30000" } as never} />);
    expect(must<HTMLInputElement>("input-purchase-price").value).toBe("9000");
    expect(must<HTMLInputElement>("input-expected-sale-price").value).toBe("30000");
  });
});
