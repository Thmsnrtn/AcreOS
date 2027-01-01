// @vitest-environment jsdom
/**
 * The mobile-home utility split — the client caller of
 * POST /api/properties/:id/utility-billback/generate, mounted through the REAL
 * UnitsPanel (react-dom/client + a fetch stub, the repo pattern), so what is
 * proven is the path a customer takes: Units tab → "Split a utility bill" →
 * dialog → the real route. If the entry point, the mount or the path go, this
 * goes red — "no client caller" cannot silently come back.
 *
 *   1. only a property with pads offers it (an apartment building does not);
 *   2. each method sends the right body — dollars to whole cents, percents to
 *      basis points, pads chosen by name and sent by id — and Work out the split
 *      stays disabled until the inputs are valid (fixed share: every pad's share);
 *   3. a server refusal is shown in the server's own words, never replaced;
 *   4. the result shows one statement per billed pad, the vacant pad named, and
 *      says nothing was charged and no money moved — and the copy before it says
 *      so too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../client/src/components/property-combobox", () => ({
  PropertyCombobox: () => React.createElement("span", null, "property"),
}));

import { getQueryFn } from "../../client/src/lib/queryClient";
import { UnitsPanel } from "../../client/src/components/rentals/units-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base = {
  bedrooms: null, bathrooms: null, squareFeet: null, marketRentCents: null, notes: null,
  leaseCount: 0, activeLeaseCount: 0, homeOwnership: null,
  chattelTitleType: null, chattelVin: null, chattelTitleStatus: null, chattelTitleNotes: null,
};
const PADS = [
  { ...base, id: "pad-1", label: "Lot 1", kind: "pad", status: "active" },
  { ...base, id: "pad-2", label: "Lot 2", kind: "pad", status: "active" },
  { ...base, id: "pad-9", label: "Lot 9 (retired)", kind: "pad", status: "retired" },
];
const APARTMENT = { ...base, id: "unit-1", label: "3B", kind: "unit", status: "active" };
const GENERATE = "/api/properties/7/utility-billback/generate";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let calls: Array<{ method: string; url: string; body: any }>;
let units: unknown[];
let generateReply: () => Response;
let root: Root;
let host: HTMLDivElement;

const OK = {
  posted: false,
  frozenCount: 1,
  statementMarkdown: "## Utility billback\n- Lot 2: vacant — not billed\n> RangeMeridian has not charged anyone and moved no money.",
  padStatements: [
    { unitId: "pad-1", label: "Lot 1", text: "Utility statement — Lot 1\nAmount: $50.00" },
    { unitId: "pad-2", label: "Lot 2", text: "Utility statement — Lot 2\nThis pad is vacant for the period." },
  ],
};

beforeEach(() => {
  calls = [];
  units = [...PADS, APARTMENT];
  generateReply = () => json(OK);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/api/rentals/properties/7/units") return json({ units, count: units.length });
    if (url === GENERATE && method === "POST") return generateReply();
    return json({});
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const $ = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const field = (id: string) => document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
function type(el: Element, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, queryFn: getQueryFn({ on401: "throw" }) } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(UnitsPanel, { initialPropertyId: 7 })));
  });
  await settle();
}
async function open() {
  await mount();
  await act(async () => { $("utility-billback-open")!.click(); });
  await settle();
  expect($("utility-billback-dialog"), "the Units tab did not open the split dialog").not.toBeNull();
}
function fillCommon() {
  type(field("billback-utility"), "water");
  type(field("billback-start"), "2026-01-01");
  type(field("billback-end"), "2026-01-31");
}
const generateBtn = () => $("billback-generate") as HTMLButtonElement;
const posts = () => calls.filter((c) => c.method === "POST" && c.url === GENERATE);

describe("1. only a park offers it", () => {
  it("a property with pads offers the split, and says nothing is charged", async () => {
    await mount();
    expect($("utility-billback-open")).not.toBeNull();
    expect(document.body.textContent).toMatch(/Nothing is charged and no money moves/);
  });

  it("an apartment building (no pads) does not", async () => {
    units = [APARTMENT];
    await mount();
    expect($("utility-billback-open")).toBeNull();
  });
});

describe("2. each method sends the right body", () => {
  it("equal share: the bill in whole cents, basis equal, nothing sent until the inputs are valid", async () => {
    await open();
    expect(generateBtn().disabled).toBe(true);
    fillCommon();
    type(field("billback-bill"), "1480.7");
    expect(generateBtn().disabled).toBe(false);
    type(field("billback-bill"), "12.345"); // a third decimal is not cents
    expect(generateBtn().disabled).toBe(true);
    type(field("billback-bill"), "1480.7");
    await act(async () => { generateBtn().click(); });
    await settle();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toEqual({
      utilityKind: "water", periodStart: "2026-01-01", periodEnd: "2026-01-31",
      method: "rubs", basis: "equal", masterBillCents: 148_070,
    });
  });

  it("a period that ends before it starts cannot be submitted", async () => {
    await open();
    fillCommon();
    type(field("billback-end"), "2025-12-31");
    type(field("billback-bill"), "10");
    expect(generateBtn().disabled).toBe(true);
  });

  it("sub-meter: the rate in cents, no master bill", async () => {
    await open();
    fillCommon();
    type(field("billback-method"), "submeter");
    type(field("billback-rate"), "0.05");
    await act(async () => { generateBtn().click(); });
    await settle();
    expect(posts()[0].body).toMatchObject({ method: "submeter", ratePerUnitCents: 5 });
    expect(posts()[0].body).not.toHaveProperty("masterBillCents");
  });

  it("sub-meter: a rate below a cent is sent as typed", async () => {
    await open();
    fillCommon();
    type(field("billback-method"), "submeter");
    for (const [typed, cents] of [["0.125", 12.5], ["0.004275", 0.4275], [".1", 10], ["3", 300]] as const) {
      type(field("billback-rate"), typed);
      await act(async () => { generateBtn().click(); });
      await settle();
      expect(posts().at(-1)!.body.ratePerUnitCents, typed).toBe(cents);
    }
  });

  it("says why the button is off, one reason at a time, and points the button at it", async () => {
    await open();
    const why = () => $("billback-why")!.textContent;
    expect(generateBtn().getAttribute("aria-describedby")).toBe($("billback-why")!.id);
    expect(why()).toBe("Choose the utility.");
    type(field("billback-utility"), "water");
    expect(why()).toMatch(/start and end dates/);
    fillCommon();
    expect(why()).toBe("Enter the master bill.");
    type(field("billback-bill"), "12.345");
    expect(why()).toMatch(/dollars and cents, like 1480\.75/);
    type(field("billback-method"), "submeter");
    expect(why()).toBe("Enter your rate per meter unit.");
    type(field("billback-rate"), "0.1234567");
    expect(why()).toMatch(/six decimals or fewer/);
    expect(generateBtn().disabled).toBe(true);
    type(field("billback-rate"), "0.125");
    expect(why()).toMatch(/A statement is saved/);
    expect(generateBtn().disabled).toBe(false);
    type(field("billback-method"), "fixed_share");
    type(field("billback-bill"), "100");
    expect(why()).toBe("Enter a share for Lot 1 and 1 more, with two decimals or fewer.");
  });

  it("fixed share: a labelled input per ACTIVE pad (not the retired one), percents as basis points, disabled until every pad has one", async () => {
    await open();
    fillCommon();
    type(field("billback-method"), "fixed_share");
    type(field("billback-bill"), "100");
    expect(document.querySelector('label[for="billback-share-pad-1"]')!.textContent).toBe("Lot 1");
    expect(document.getElementById("billback-share-pad-9"), "a retired pad is not billed").toBeNull();
    type(field("billback-share-pad-1"), "62.5");
    expect(generateBtn().disabled, "pad 2 has no share yet").toBe(true);
    type(field("billback-share-pad-2"), "37.5");
    expect($("billback-share-total")!.textContent).toMatch(/100\.00%/);
    await act(async () => { generateBtn().click(); });
    await settle();
    expect(posts()[0].body).toMatchObject({
      method: "fixed_share",
      masterBillCents: 10_000,
      fixedShareBpsByUnitId: { "pad-1": 6_250, "pad-2": 3_750 },
    });
  });
});

describe("3. a refusal is the server's own words", () => {
  it("shows the server's message verbatim and no result", async () => {
    generateReply = () => json({ error: "bad_request", message: "No fixed share is recorded for: Lot 2. Refusing to guess one.", statusCode: 400 }, 400);
    await open();
    fillCommon();
    type(field("billback-bill"), "10");
    await act(async () => { generateBtn().click(); });
    await settle();
    // Exactly the server's sentence — not wrapped in a status prefix or generic copy.
    expect($("billback-refusal")!.querySelector("p:last-child")!.textContent).toBe(
      "No fixed share is recorded for: Lot 2. Refusing to guess one.",
    );
    expect($("billback-result")).toBeNull();
  });
});

describe("4. the result: a statement per pad, nothing charged", () => {
  it("renders each pad's statement, a print action, and the no-charge statement", async () => {
    await open();
    fillCommon();
    type(field("billback-bill"), "100");
    await act(async () => { generateBtn().click(); });
    await settle();
    expect($("billback-pad-pad-1")!.textContent).toContain("Amount: $50.00");
    expect($("billback-pad-pad-2")!.textContent).toContain("vacant");
    expect($("billback-print")).not.toBeNull();
    expect($("billback-summary")!.textContent).toMatch(/has not charged anyone and moved no money/);
  });

  it("takes the split and its statements off the screen when any input changes, and says so", async () => {
    await open();
    fillCommon();
    type(field("billback-bill"), "100");
    const workOut = async () => { await act(async () => { generateBtn().click(); }); await settle(); };
    const shown = () => [$("billback-result"), $("billback-print"), $("billback-pad-pad-1")].filter(Boolean).length;
    const changes: Array<[string, string, string]> = [
      ["billback-bill", "200", "100"],
      ["billback-utility", "sewer", "water"],
      ["billback-start", "2026-01-02", "2026-01-01"],
      ["billback-end", "2026-01-30", "2026-01-31"],
      ["billback-method", "submeter", "equal"],
    ];
    for (const [id, changed, back] of changes) {
      type(field(id), back);
      await workOut();
      expect(shown(), id).toBe(3);
      expect($("billback-out-of-date")).toBeNull();
      type(field(id), changed);
      expect(shown(), `${id} changed`).toBe(0);
      expect($("billback-out-of-date")!.textContent).toContain("You changed something after working out the split");
      type(field(id), back);
    }
  });

  it("drops an answer that arrives after the form has changed, and a refusal too", async () => {
    await open();
    fillCommon();
    type(field("billback-bill"), "100");
    let answer!: (r: Response) => void;
    generateReply = () => new Promise<Response>((r) => { answer = r; }) as never;
    await act(async () => { generateBtn().click(); });
    type(field("billback-bill"), "200");
    await act(async () => { answer(json(OK)); });
    await settle();
    expect($("billback-result")).toBeNull();
    expect($("billback-out-of-date")).not.toBeNull();
    generateReply = () => json({ error: "bad_request", message: "No.", statusCode: 400 }, 400);
    await act(async () => { generateBtn().click(); });
    await settle();
    expect($("billback-refusal")).not.toBeNull();
    type(field("billback-bill"), "300");
    expect($("billback-refusal")).toBeNull();
  });

  it("calls nothing but the generate route — no charge, no payment endpoint", async () => {
    await open();
    fillCommon();
    type(field("billback-bill"), "100");
    await act(async () => { generateBtn().click(); });
    await settle();
    const writes = calls.filter((c) => c.method !== "GET").map((c) => c.url);
    expect(writes).toEqual([GENERATE]);
  });
});
