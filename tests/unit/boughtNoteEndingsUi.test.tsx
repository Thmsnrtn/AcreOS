// @vitest-environment jsdom
/**
 * The controls behind a bought note's changes, as the person sees them: closing
 * a loss-mit case says what happens to the note first, "Modified" asks for the
 * new terms and lists what changes, "Mark sold" leaves an unknown price unknown,
 * the paid-through correction needs a reason, and a refusal is shown in the
 * server's words with the dialog still open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: () => {} }), toast: () => {} }));
vi.mock("../../client/src/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode }) =>
    React.createElement("select", { value, onChange: (e: React.ChangeEvent<HTMLSelectElement>) => onValueChange(e.target.value) }, children),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => React.createElement("option", { value }, children),
}));

vi.mock("../../client/src/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isLoading: false }) }));
vi.mock("../../client/src/hooks/use-organization", () => ({ useOrganization: () => ({ data: null }) }));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));

import NotesPage from "../../client/src/pages/notes";
import { NoteLossMitCard } from "../../client/src/components/note-loss-mit-card";
import { NoteLifecycleCard } from "../../client/src/components/notes/NoteLifecycleCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOTE = {
  id: "n1", status: "performing", currentBalanceCents: 6_000_000, interestRateBps: 900, paymentAmountCents: 81_250,
  maturityDate: "2036-02-01", nextPaymentDate: "2026-12-01", paidThroughDate: "2026-11-01" as string | null, firstPaymentDate: "2026-03-01" as string | null, ending: null,
};
const CASE = { id: "c1", noteId: "n1", status: "open", state: "TX", daysPastDueAtOpen: 62, scraCheckedAt: null, scraActiveDuty: null, openedAt: "2026-10-01T00:00:00Z", closedAt: null, summary: null };

let root: Root;
let container: HTMLDivElement;
let sent: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
let reads: Record<string, { status: number; body: unknown }> = {};
let writes: Array<{ status: number; body: unknown }> = [];

beforeEach(() => {
  sent = [];
  writes = [];
  reads = {
    "/api/notes/n1/loss-mit-case": { status: 200, body: { case: CASE } },
    "/api/loss-mit-cases/c1/actions": { status: 200, body: { actions: [] } },
    "/api/notes/n1/payoff": { status: 200, body: { accrualStart: "2026-11-01" } },
    "/api/notes/n1/assignments": { status: 200, body: { assignments: [] } },
  };
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? "GET";
    let reply = reads[path] ?? { status: 404, body: { message: `no fixture for ${path}` } };
    if (method !== "GET") {
      sent.push({ method, path, body: JSON.parse(String(init?.body)) });
      reply = writes.shift() ?? { status: 200, body: { note: { status: "performing" } } };
    }
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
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

async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function show(el: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client }, el)); });
  await flush();
}
const byId = (id: string) => document.body.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
async function press(testId: string) {
  const el = byId(testId);
  expect(el, testId).toBeTruthy();
  await act(async () => { el!.click(); });
  await flush();
}
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;
  expect(document.body.querySelector(`label[for="${id}"]`), `a label for ${id}`).toBeTruthy();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function choose(option: string) {
  const el = document.body.querySelector<HTMLSelectElement>("select")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, option);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}
const said = () => document.body.textContent ?? "";

describe("closing a loss-mit case", () => {
  const openDialog = async (note = NOTE) => {
    await show(React.createElement(NoteLossMitCard, { note }));
    await press("button-open-close-case");
  };

  it("says what each outcome does to the note", async () => {
    await openDialog();
    expect(byId("case-outcome-effect")!.textContent).toContain("The note stays open");
    await choose("closed_foreclosed");
    expect(byId("case-outcome-effect")!.textContent).toContain("becomes foreclosed");
    await choose("closed_short_sale");
    expect(byId("case-outcome-effect")!.textContent).toMatch(/Record the sale money as a payment on the note first.*becomes written off/);
    await press("button-close-case");
    expect(sent).toEqual([{ method: "PATCH", path: "/api/loss-mit-cases/c1", body: { status: "closed_short_sale" } }]);
  });

  it("modified: lists what changes, sends only that, and starts on the day interest is paid up to", async () => {
    await openDialog();
    await choose("closed_modified");
    expect(byId("terms-changes")!.textContent).toBe("No terms change.");
    expect((document.getElementById("terms-start") as HTMLInputElement).value).toBe("2026-11-01");
    await type("terms-rate", "5");
    await type("terms-payment", "$600");
    expect(byId("terms-changes")!.textContent).toContain("Interest rate: 9.00% to 5.00%");
    expect(byId("terms-changes")!.textContent).toContain("Monthly payment: $812.50 to $600.00");
    await press("button-close-case");
    expect(sent[0].body).toEqual({ status: "closed_modified", terms: { interestRateBps: 500, paymentAmountCents: 60_000, effectiveDate: "2026-11-01" } });
  });

  it("a rate that can't be read is never sent", async () => {
    await openDialog();
    await choose("closed_modified");
    for (const bad of ["", "five", "5.125"]) {
      await type("terms-rate", bad);
      expect(byId("button-close-case")!.disabled, bad).toBe(true);
    }
  });

  it("a refusal is shown in the server's words and the dialog stays", async () => {
    await openDialog();
    writes = [{ status: 422, body: { message: "A new rate has to start on 2026-11-01. Nothing was changed." } }];
    await press("button-close-case");
    expect(byId("close-case-refused")!.textContent).toBe("A new rate has to start on 2026-11-01. Nothing was changed.");
    expect(byId("button-close-case")).toBeTruthy();
  });

  it("a case that could not be read is an error, not \"no open case\"", async () => {
    reads["/api/notes/n1/loss-mit-case"] = { status: 500, body: { message: "x" } };
    await show(React.createElement(NoteLossMitCard, { note: NOTE }));
    expect(said()).toContain("We couldn't load this note's case");
    expect(said()).not.toContain("No open case");
    expect(byId("open-loss-mit-button")).toBeNull();
  });
});

describe("paid-through, sold and reopen", () => {
  it("the correction needs a changed date and a reason, and asks for a first payment date only when none is on file", async () => {
    await show(React.createElement(NoteLifecycleCard, { note: NOTE }));
    await press("button-correct-paid-through");
    expect(document.getElementById("note-first-payment")).toBeNull();
    await type("note-paid-through-reason", "Seller's ledger was wrong");
    expect(byId("button-save-note-lifecycle")!.disabled).toBe(true);
    await type("note-paid-through", "2026-10-01");
    await press("button-save-note-lifecycle");
    expect(sent).toEqual([{ method: "POST", path: "/api/notes/n1/paid-through", body: { paidThroughDate: "2026-10-01", reason: "Seller's ledger was wrong" } }]);
    expect(byId("button-save-note-lifecycle"), "the dialog closes on success").toBeNull();
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await show(React.createElement(NoteLifecycleCard, { note: { ...NOTE, firstPaymentDate: null, paidThroughDate: null } }));
    await press("button-correct-paid-through");
    expect(document.getElementById("note-first-payment")).toBeTruthy();
  });

  it("mark sold: an unknown price is sent as unknown, and the sale paperwork fills in what it holds", async () => {
    await show(React.createElement(NoteLifecycleCard, { note: NOTE }));
    await press("button-mark-sold");
    expect(byId("button-save-note-lifecycle")!.disabled, "no date yet").toBe(true);
    await type("note-sale-date", "2026-12-05");
    await type("note-sale-price", "forty");
    expect(byId("button-save-note-lifecycle")!.disabled).toBe(true);
    await type("note-sale-price", "");
    await press("button-save-note-lifecycle");
    expect(sent[0]).toMatchObject({ path: "/api/notes/n1/mark-sold", body: { saleDate: "2026-12-05", salePriceCents: null } });

    await act(async () => { root.unmount(); });
    root = createRoot(container);
    reads["/api/notes/n1/assignments"].body = { assignments: [
      { status: "voided", saleDate: "2026-12-09", salePriceCents: 1 },
      { status: "signed", saleDate: "2026-12-04", salePriceCents: 4_150_000 },
    ] };
    await show(React.createElement(NoteLifecycleCard, { note: NOTE }));
    await press("button-mark-sold");
    expect((document.getElementById("note-sale-date") as HTMLInputElement).value).toBe("2026-12-04");
    expect((document.getElementById("note-sale-price") as HTMLInputElement).value).toBe("41500.00");
  });

  it("an ended note says how it ended, calls the balance history, and offers only the way back", async () => {
    const ending = { status: "charged_off" as const, recordedAt: "2026-12-05T15:00:00Z", reason: null, caseOutcome: "closed_short_sale" as const, saleDate: null, salePriceCents: null };
    await show(React.createElement(NoteLifecycleCard, { note: { ...NOTE, status: "charged_off", ending } }));
    expect(byId("note-ending")!.textContent).toMatch(/Written off\. Short sale closed.*\$60,000\.00 balance is kept as history/);
    expect(byId("button-mark-sold")).toBeNull();
    expect(byId("button-correct-paid-through")).toBeNull();
    writes = [{ status: 422, body: { message: "Enter the date this note is paid through.", details: { needs: "paidThroughDate" } } }];
    await press("button-reopen-note");
    expect(document.getElementById("note-reopen-paid-through")).toBeNull();
    await type("note-reopen-reason", "Recorded by mistake");
    await press("button-save-note-lifecycle");
    expect(byId("note-lifecycle-refused")!.textContent).toBe("Enter the date this note is paid through.");
    await type("note-reopen-paid-through", "2026-12-01");
    await press("button-save-note-lifecycle");
    expect(sent.at(-1)!.body).toEqual({ reason: "Recorded by mistake", paidThroughDate: "2026-12-01" });
  });

  it("a sold note with no price on record says so", async () => {
    const ending = { status: "sold" as const, recordedAt: null, reason: null, caseOutcome: null, saleDate: null, salePriceCents: null };
    await show(React.createElement(NoteLifecycleCard, { note: { ...NOTE, status: "sold", ending } }));
    expect(byId("note-ending")!.textContent).toContain("Sale date: not recorded. Sale price: not recorded.");
  });
});

describe("the notes list", () => {
  it("an ended note shows how it ended, with nothing due and nothing late; an open one still ages", async () => {
    const row = (id: string, status: string) => ({ ...NOTE, id, status, noteNumber: id, payerName: `Payer ${id}`, daysDelinquent: 135, delinquencyStatus: "default_candidate" });
    reads["/api/notes/acquired?limit=100&offset=0"] = { status: 200, body: { notes: [row("gone", "charged_off"), row("open", "default")], limit: 100, offset: 0, count: 2, total: 2 } };
    await show(React.createElement(NotesPage));
    expect(byId("notes-row-gone")!.textContent).toContain("None, this note has ended");
    expect(byId("notes-row-gone")!.textContent).toContain("Written off");
    expect(byId("notes-aging-gone")!.textContent).toBe("Not aging");
    expect(byId("notes-card-gone")!.textContent).not.toMatch(/135|Next payment/);
    expect(byId("notes-aging-open")!.textContent).toContain("135d");
    const counted = [...document.body.querySelectorAll('[data-testid^="notes-ladder-bucket-"]')].map((b) => Number(/\d+$/.exec(b.textContent ?? "")![0]));
    expect(counted.reduce((a, b) => a + b, 0), "only the open note is on the ladder").toBe(1);
  });
});
