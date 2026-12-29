// @vitest-environment jsdom
/**
 * The pickers that replaced "Lead ID" / "Deal ID" / "Note ID" inputs.
 *
 * A customer chooses the record by what they recognise it by; the id is what
 * the form SENDS, never what the person reads or types. Proven here on the real
 * components against a fetch that behaves like the endpoints they read:
 * the options read as names and addresses (never `#12`), choosing one reports
 * its id, a pool takes several, an optional link can be cleared, a list shorter
 * than the book says so, and a failed read is a failure, not "none yet".
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import fs from "node:fs";
import path from "node:path";

import { RecordCombobox } from "../../client/src/components/record-combobox";
import { DealCombobox, LeadCombobox, NoteCombobox } from "../../client/src/components/record-pickers";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // cmdk and Radix read these from the browser.
  (globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
});

let container: HTMLDivElement;
let root: Root;
const urls: string[] = [];
let leadReply: { status: number; body: unknown } = { status: 200, body: {} };

const LEADS = {
  data: [
    { id: 11, firstName: "Ada", lastName: "Reyes", email: "ada@example.com", phone: null },
    { id: 12, firstName: "Ben", lastName: "Okafor", email: null, phone: "555-0101" },
  ],
  total: 40, page: 1, pageSize: 25, totalPages: 2,
};
const DEALS_P1 = {
  data: [
    { id: 21, propertyId: 7, type: "acquisition", status: "in_escrow" },
    { id: 22, propertyId: 8, type: "disposition", status: "negotiating" },
  ],
  total: 3, page: 1, pageSize: 100, totalPages: 2,
};
const DEALS_P2 = { data: [{ id: 23, propertyId: 7, type: "acquisition", status: "closed" }], total: 3, page: 2, pageSize: 100, totalPages: 2 };
const PROPERTIES = [
  { id: 7, address: "12 Elm St", county: "Travis", state: "TX", apn: "A-7", sizeAcres: null },
  { id: 8, address: null, county: "Maricopa", state: "AZ", apn: "B-8", sizeAcres: "2.5" },
];
const NOTES = [
  { id: 31, propertyId: 7, currentBalance: "48250" },
  { id: 32, propertyId: null, currentBalance: "9000" },
];

beforeEach(() => {
  urls.length = 0;
  leadReply = { status: 200, body: LEADS };
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      urls.push(url);
      let status = 200;
      let body: unknown = {};
      if (url.startsWith("/api/leads")) ({ status, body } = leadReply);
      else if (url.startsWith("/api/deals")) body = url.includes("page=2") ? DEALS_P2 : DEALS_P1;
      else if (url.startsWith("/api/properties")) body = { data: PROPERTIES, total: 2, page: 1, pageSize: 100, totalPages: 1 };
      else if (url === "/api/notes") body = NOTES;
      return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

async function flush(times = 8) {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function mount(el: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client }, el)); });
  await flush();
}
async function openPicker() {
  const trigger = container.querySelector<HTMLElement>('[role="combobox"]')!;
  expect(trigger, "the picker trigger").not.toBeNull();
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" } as any));
    trigger.click();
  });
  await flush();
}
const popover = () => document.body;
const items = () => [...document.body.querySelectorAll<HTMLElement>("[cmdk-item]")].map((i) => i.textContent?.trim() ?? "");
async function pick(text: RegExp) {
  const el = [...document.body.querySelectorAll<HTMLElement>("[cmdk-item]")].find((i) => text.test(i.textContent ?? ""));
  expect(el, `an option matching ${text}`).toBeTruthy();
  await act(async () => { el!.click(); });
  await flush();
}

describe("RecordCombobox", () => {
  const opts = [{ id: 1, label: "Ada Reyes" }, { id: 2, label: "Ben Okafor" }];

  it("names what is chosen, never its number", async () => {
    await mount(React.createElement(RecordCombobox, { selected: [2], onPick: () => {}, options: opts, noun: "lead" }));
    const trigger = container.querySelector('[role="combobox"]')!;
    expect(trigger.textContent).toBe("Ben Okafor");
    expect(trigger.textContent).not.toMatch(/\b2\b|#/);
  });

  it("says what to do when nothing is chosen, and is named for a screen reader", async () => {
    await mount(React.createElement(RecordCombobox, { selected: [], onPick: () => {}, options: opts, noun: "deal" }));
    const trigger = container.querySelector('[role="combobox"]')!;
    expect(trigger.textContent).toBe("Choose a deal…");
    expect(trigger.getAttribute("aria-label")).toBe("Choose a deal");
  });

  it("a single pick reports the id, and 'No deal' clears an optional link", async () => {
    const onPick = vi.fn();
    const onClear = vi.fn();
    await mount(React.createElement(RecordCombobox, { selected: [1], onPick, onClear, options: opts, noun: "deal" }));
    await openPicker();
    expect(items()).toEqual(["No deal", "Ada Reyes", "Ben Okafor"]);
    await pick(/Ben/);
    expect(onPick).toHaveBeenCalledWith(2);
    await openPicker();
    await pick(/No deal/);
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("a pool takes several and says how many are chosen", async () => {
    const onPick = vi.fn();
    await mount(React.createElement(RecordCombobox, { selected: [1, 2], onPick, options: opts, noun: "note", multiple: true }));
    expect(container.querySelector('[role="combobox"]')!.textContent).toBe("2 notes chosen");
    await openPicker();
    await pick(/Ada/);
    expect(onPick).toHaveBeenCalledWith(1);
    // The list stays open for the next choice.
    expect(items().length).toBeGreaterThan(0);
  });

  it("filters the loaded options as the person types when the list is not server-searched", async () => {
    await mount(React.createElement(RecordCombobox, { selected: [], onPick: () => {}, options: opts, noun: "lead" }));
    await openPicker();
    const input = popover().querySelector<HTMLInputElement>("[cmdk-input]")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, "okaf"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await flush();
    expect(items()).toEqual(["Ben Okafor"]);
  });

  it("says when the list is shorter than the book, and offers the rest", async () => {
    const more = vi.fn();
    await mount(React.createElement(RecordCombobox, { selected: [], onPick: () => {}, options: opts, noun: "deal", total: 250, onLoadMore: more }));
    await openPicker();
    const note = popover().querySelector('[data-testid="record-combobox-more"]')!;
    expect(note.textContent).toMatch(/Showing 2 of 250/);
    await act(async () => { [...note.querySelectorAll("button")].find((b) => /Show more/.test(b.textContent ?? ""))!.click(); });
    expect(more).toHaveBeenCalledTimes(1);
  });

  it("a failed read is an alert with a retry, not 'none yet'", async () => {
    const retry = vi.fn();
    await mount(React.createElement(RecordCombobox, { selected: [], onPick: () => {}, options: [], noun: "lead", isError: true, onRetry: retry }));
    await openPicker();
    const alert = popover().querySelector('[role="alert"]')!;
    expect(alert.textContent).toMatch(/Couldn't load your leads/);
    expect(popover().textContent).not.toMatch(/No leads yet/);
    await act(async () => { alert.querySelector("button")!.click(); });
    expect(retry).toHaveBeenCalled();
  });

  it("an empty book is said plainly", async () => {
    await mount(React.createElement(RecordCombobox, { selected: [], onPick: () => {}, options: [], noun: "note" }));
    await openPicker();
    expect(popover().textContent).toMatch(/No notes yet/);
  });
});

describe("LeadCombobox", () => {
  it("lists leads by name and how to reach them, and a pick reports the lead's id", async () => {
    const onChange = vi.fn();
    await mount(React.createElement(LeadCombobox, { value: null, onChange }));
    await openPicker();
    expect(items()).toEqual(["Ada Reyes · ada@example.com", "Ben Okafor · 555-0101"]);
    expect(popover().querySelector('[data-testid="record-combobox-more"]')!.textContent).toMatch(/Showing 2 of 40 — type to narrow/);
    await pick(/Ben/);
    expect(onChange).toHaveBeenCalledWith(12);
  });

  it("searches on the server, so a lead past the first page can be found", async () => {
    await mount(React.createElement(LeadCombobox, { value: null, onChange: () => {} }));
    await openPicker();
    const input = popover().querySelector<HTMLInputElement>("[cmdk-input]")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(input, "okafor"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    await flush();
    expect(urls.some((u) => u.startsWith("/api/leads") && /[?&]q=okafor/.test(u))).toBe(true);
  });

  it("a failed lead read is shown as a failure", async () => {
    leadReply = { status: 500, body: { message: "boom" } };
    await mount(React.createElement(LeadCombobox, { value: null, onChange: () => {} }));
    await openPicker();
    expect(popover().querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("DealCombobox", () => {
  it("names each deal by what it is on and where it stands — never by number", async () => {
    await mount(React.createElement(DealCombobox, { value: null, onChange: () => {} }));
    await openPicker();
    expect(items()[0]).toMatch(/^Purchase of 12 Elm St · APN A-7 · in escrow$/);
    expect(items()[1]).toMatch(/^Sale of Maricopa, AZ · APN B-8 \(2\.5 ac\) · negotiating$/);
    expect(items().join(" ")).not.toMatch(/#|\b2[123]\b/);
  });

  it("reads the book a page at a time and 'Show more' reaches the rest", async () => {
    const onChange = vi.fn();
    await mount(React.createElement(DealCombobox, { value: null, onChange }));
    await openPicker();
    expect(popover().querySelector('[data-testid="record-combobox-more"]')!.textContent).toMatch(/Showing 2 of 3/);
    await act(async () => {
      [...popover().querySelectorAll<HTMLElement>('[data-testid="record-combobox-more"] button')].find((b) => /Show more/.test(b.textContent ?? ""))!.click();
    });
    await flush();
    expect(urls.some((u) => u.startsWith("/api/deals") && u.includes("page=2"))).toBe(true);
    expect(items().length).toBe(3);
    await pick(/closed/);
    expect(onChange).toHaveBeenCalledWith(23);
  });
});

describe("NoteCombobox", () => {
  it("names each note by its property and balance, and a pool toggles ids", async () => {
    const onPick = vi.fn();
    await mount(React.createElement(NoteCombobox, { selected: [], onPick, multiple: true }));
    await openPicker();
    expect(items()).toEqual(["12 Elm St · APN A-7 · $48,250 balance", "Note · $9,000 balance"]);
    await pick(/Elm/);
    expect(onPick).toHaveBeenCalledWith(31);
  });
});

describe("the note-payment reversal asks which payment bounced, from a list", () => {
  const PAYMENTS = {
    payments: [
      { id: "pay-aaa", noteId: "n1", paymentDate: "2026-09-01", principalCents: 90000, interestCents: 10000, escrowCents: 0, lateFeeCents: 0, unappliedCents: 0, paymentType: "regular", originalPaymentId: null },
      { id: "pay-bbb", noteId: "n1", paymentDate: "2026-10-01", principalCents: 91000, interestCents: 9000, escrowCents: 0, lateFeeCents: 0, unappliedCents: 0, paymentType: "regular", originalPaymentId: null },
      // pay-bbb already bounced once: its reversal row is not offered, and neither is pay-bbb.
      { id: "pay-rev", noteId: "n1", paymentDate: "2026-10-05", principalCents: -91000, interestCents: -9000, escrowCents: 0, lateFeeCents: 0, unappliedCents: 0, paymentType: "nsf_reversal", originalPaymentId: "pay-bbb" },
    ],
  };
  const NOTE = { id: "n1", noteNumber: "N-1", payerName: "Ada Reyes", currentBalanceCents: 5_000_000, unappliedBalanceCents: 0, status: "active" } as any;

  async function openReversal() {
    vi.resetModules();
    vi.doMock("../../client/src/components/ui/select", () => ({
      Select: ({ value, onValueChange, children }: any) =>
        React.createElement("select", { value, onChange: (e: any) => onValueChange(e.target.value) }, React.createElement("option", { value: "" }, "—"), children),
      SelectTrigger: () => null,
      SelectValue: () => null,
      SelectContent: ({ children }: any) => React.createElement(React.Fragment, null, children),
      SelectItem: ({ value, children }: any) => React.createElement("option", { value }, children),
    }));
    vi.doMock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: () => {} }) }));
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      urls.push(String(input));
      return Promise.resolve(new Response(JSON.stringify(String(input).endsWith("/payments") ? PAYMENTS : {}), { status: 200, headers: { "Content-Type": "application/json" } }));
    }));
    const { NoteRecordPaymentModal } = await import("../../client/src/components/note-record-payment-modal");
    await mount(React.createElement(NoteRecordPaymentModal, { open: true, onOpenChange: () => {}, note: NOTE }));
    const typeSelect = [...document.body.querySelectorAll<HTMLSelectElement>("select")].find((el) => [...el.options].some((o) => o.value === "nsf_reversal"))!;
    expect(typeSelect, "the payment-type select").toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => { setter.call(typeSelect, "nsf_reversal"); typeSelect.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
  }

  afterEach(() => { vi.doUnmock("../../client/src/components/ui/select"); vi.doUnmock("../../client/src/hooks/use-toast"); });

  it("no id field is asked for — the person chooses the payment by its date and amount", async () => {
    await openReversal();
    expect(document.body.textContent).not.toMatch(/Original payment ID|UUID/);
    expect(urls.some((u) => u === "/api/notes/n1/payments")).toBe(true);
    const label = document.body.querySelector('label[for="orig-id"]')!;
    // 2026-12-28: the list also holds "Apply held funds" entries, which didn't bounce.
    expect(label.textContent).toBe("Entry to reverse");
    const select = [...document.body.querySelectorAll<HTMLSelectElement>("select")].find((el) => [...el.options].some((o) => o.value === "pay-aaa"))!;
    expect([...select.options].filter((o) => o.value).map((o) => o.textContent)).toEqual(["2026-09-01 · $1,000.00 · regular"]);
  });
});
