// @vitest-environment jsdom
/**
 * A maintenance invoice can be entered, and Roll in tells the truth when there
 * is none (hunt 2026-12-21, rental finding 4). "Mark done" sent an empty body
 * and nothing else ever wrote an amount, so Roll in always attempted 0 tickets
 * and answered "Maintenance rolled in" / "All 0 … were already recorded".
 * The real /maintenance page and the real Expenses tab, against a fetch mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";
import { parseDollarsInput } from "../../client/src/lib/dollars-input";

const toasts = vi.hoisted(() => [] as Array<{ title?: string }>);
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: { title?: string }) => { toasts.push(t); };
  return { toast, useToast: () => ({ toast }) };
});
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: any) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("../../client/src/components/property-combobox", () => ({
  PropertyCombobox: ({ onChange, onSelect }: any) =>
    React.createElement("button", { "data-testid": "pick-property", onClick: () => (onChange ?? onSelect)(42, { id: 42, state: "TX" }) }, "pick"),
}));

import MaintenancePage from "../../client/src/pages/maintenance";
import { ExpensesPanel } from "../../client/src/components/rentals/expenses-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ticket = (over: Record<string, unknown>) => ({
  id: "t1", propertyId: 42, title: "No hot water", description: null, category: null, severity: "standard", status: "dispatched",
  submittedAt: "2026-12-01T00:00:00Z", dispatchedAt: null, completedAt: null, assignedContractorId: null, invoiceCents: null, ...over,
});
let tickets: unknown[];
let rollIn: unknown;
let writes: Array<{ method: string; url: string; body: unknown }>;
let container: HTMLDivElement;
let root: Root;

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) ?? null;
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: HTMLElement | null) {
  expect(el, "element to click").not.toBeNull();
  await act(async () => { el!.click(); });
  await flush();
}
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(document.querySelector(`label[for="${id}"]`), `label for ${id}`).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function mount(el: React.ReactElement) {
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, el)); });
  await flush();
}

beforeEach(() => {
  tickets = [ticket({})];
  writes = [];
  toasts.length = 0;
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") writes.push({ method, url, body: JSON.parse(String(init?.body ?? "null")) });
    const body = url.startsWith("/api/maintenance-tickets") ? (method === "GET" ? { tickets } : { ticket: {} })
      : url.startsWith("/api/contractors") ? { contractors: [] }
      : url.endsWith("/import-maintenance") ? rollIn
      : url.includes("/expenses") ? { expenses: [], propertyId: 42, summary: {}, totals: {} }
      : { data: [], total: 0 };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

describe("completing a maintenance ticket", () => {
  it("asks for the invoice and notes, and sends the amount in cents", async () => {
    await mount(React.createElement(MaintenancePage));
    await click(button("Mark done"));
    expect(writes, "nothing is completed before the operator confirms").toEqual([]);
    await type("ticket-invoice", "$1,150.25");
    await type("ticket-repair-notes", "Replaced the heater");
    await click(byId("button-ticket-invoice-submit"));
    expect(writes).toEqual([
      { method: "POST", url: "/api/maintenance-tickets/t1/complete", body: { invoiceCents: 115_025, repairNotes: "Replaced the heater" } },
    ]);
    expect(byId("button-ticket-invoice-submit")).toBeNull();
  });

  it("the amount is optional and a blank is not sent as $0; an unreadable amount cannot be sent", async () => {
    await mount(React.createElement(MaintenancePage));
    await click(button("Mark done"));
    await type("ticket-invoice", "about 400");
    expect((byId("button-ticket-invoice-submit") as HTMLButtonElement).disabled).toBe(true);
    await type("ticket-invoice", "");
    await click(byId("button-ticket-invoice-submit"));
    expect(writes).toEqual([{ method: "POST", url: "/api/maintenance-tickets/t1/complete", body: {} }]);
  });

  it("an invoice can be added to a ticket already done, without completing it again", async () => {
    tickets = [ticket({ status: "completed", completedAt: "2026-12-02T00:00:00Z" })];
    await mount(React.createElement(MaintenancePage));
    await click(button("Add invoice"));
    await type("ticket-invoice", "400");
    await click(byId("button-ticket-invoice-submit"));
    expect(writes).toEqual([{ method: "PATCH", url: "/api/maintenance-tickets/t1", body: { invoiceCents: 40_000 } }]);
  });
});

describe("Roll in maintenance", () => {
  async function run(answer: unknown) {
    rollIn = answer;
    await mount(React.createElement(ExpensesPanel));
    await click(byId("pick-property"));
    await click([...document.querySelectorAll("button")].find((b) => /roll in maintenance/i.test(b.textContent ?? "")) ?? null);
    await click(byId("button-import-maintenance-submit"));
    return byId("import-maintenance-result")!.textContent!;
  }

  it("says no completed ticket has an amount, instead of claiming success", async () => {
    const text = await run({ propertyId: 42, attemptedCount: 0, createdCount: 0, existedCount: 0 });
    expect(text).toContain("No completed maintenance ticket for this property has an invoice amount");
    expect(text).not.toContain("already recorded");
    expect(toasts.map((t) => t.title)).toEqual(["Nothing was added"]);
  });

  it("still reports a real roll-in and a re-run", async () => {
    expect(await run({ propertyId: 42, attemptedCount: 2, createdCount: 2, existedCount: 0 })).toContain("Recorded 2 new expense(s)");
    expect(toasts.map((t) => t.title)).toEqual(["Maintenance rolled in"]);
    rollIn = { propertyId: 42, attemptedCount: 2, createdCount: 0, existedCount: 2 };
    await click(byId("button-import-maintenance-submit"));
    expect(byId("import-maintenance-result")!.textContent).toContain("All 2 completed invoice(s) were already recorded");
  });
});

describe("parseDollarsInput", () => {
  it.each([
    ["", { kind: "blank" }], ["1150", { kind: "amount", cents: 115_000 }], ["$1,150.10", { kind: "amount", cents: 115_010 }],
    ["1.005", { kind: "invalid" }], ["-5", { kind: "invalid" }], ["1,15", { kind: "invalid" }], ["19.99", { kind: "amount", cents: 1_999 }],
  ])("%j", (raw, want) => { expect(parseDollarsInput(raw)).toEqual(want); });
});
