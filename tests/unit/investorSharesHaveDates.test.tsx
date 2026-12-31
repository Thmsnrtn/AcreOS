// @vitest-environment jsdom
/**
 * The ownership card and the year-end page, as a customer uses them (hunt 5,
 * finding 2): adding an investor asks for the first day, removing one asks for
 * the last, a mistake is deleted in words that say so, and a share with no
 * start date is named on both screens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toasts = vi.hoisted(() => [] as Array<{ title: string; description?: string }>);
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: (typeof toasts)[number]) => void toasts.push(t) }) }));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("../../client/src/components/notes/Form1098Panel", () => ({ Form1098Panel: () => null }));

import { NoteSplitsCard } from "../../client/src/components/note-splits-card";
import NotesTaxReadinessPage from "../../client/src/pages/notes-tax-readiness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const split = (id: string, investorName: string, percentageBps: number, effectiveFrom: string | null, effectiveTo: string | null = null) => ({
  id, noteId: "n1", investorLeadId: null, investorName, investorEmail: null, role: "lp", percentageBps, effectiveFrom, effectiveTo, notes: null, createdAt: "2026-01-01",
});
const SHARES = {
  today: "2026-12-30", totalBps: 5000, unallocatedBps: 5000,
  splits: [split("old", "Undated Uma", 2000, null), split("now", "Current Cal", 3000, "2026-11-01"), split("gone", "Gone Gil", 7000, "2026-01-01", "2026-10-31")],
};
const NO_START = "No start date is recorded for this share, so it counts from the first payment.";

let root: Root;
let container: HTMLDivElement;
let answers: Record<string, unknown>;
let refuse: string | null;
const sent: Array<[string, string, unknown]> = [];

beforeEach(() => {
  sent.length = 0;
  toasts.length = 0;
  refuse = null;
  answers = { "/api/notes/n1/splits": SHARES };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (init?.method && init.method !== "GET") {
      sent.push([init.method, url, init.body ? JSON.parse(String(init.body)) : undefined]);
      return refuse ? json({ message: refuse }, 400) : json({});
    }
    const key = Object.keys(answers).find((k) => url.startsWith(k));
    return json(key ? answers[key] : {});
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
const card = () => show(React.createElement(NoteSplitsCard, { noteId: "n1", currentBalanceCents: 1_000_000 }));
const $ = (id: string) => document.body.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const page = () => document.body.textContent ?? "";
async function press(id: string) {
  expect($(id), id).toBeTruthy();
  await act(async () => { $(id).click(); });
  await flush();
}
async function type(id: string, value: string) {
  expect(document.body.querySelector(`label[for="${id}"]`), `a label for ${id}`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(id), value);
    field(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the ownership card", () => {
  it("lists current shares and, apart from them, ended ones, and names the one with no start date", async () => {
    await card();
    expect($("current-shares").textContent).toContain("Current Cal");
    expect($("current-shares").textContent).toContain("From Nov 1, 2026");
    expect($("current-shares").textContent).not.toContain("Gone Gil");
    expect($("ended-shares").textContent).toContain("Jan 1, 2026 to Oct 31, 2026");
    expect($("share-old").textContent).toContain(NO_START);
    expect($("share-old").textContent).toContain("Set start date");
    expect($("share-now").textContent).not.toContain(NO_START);
  });

  it("adding asks for the first day, today on the organization's calendar unless changed", async () => {
    await card();
    await press("add-split-button");
    expect(field("share-from").value).toBe("2026-12-30");
    expect($("share-free").textContent).toBe("50.00% is free for these dates.");
    await type("investor-name", "New Nell");
    await type("percentage", "10");
    // While Gil had 70% and Uma 20%, 10% was free.
    await type("share-from", "2026-06-01");
    expect($("share-free").textContent).toBe("10.00% is free for these dates.");
    await type("percentage", "10.01");
    expect($("confirm-add-split").disabled).toBe(true);
    await type("percentage", "10");
    await type("share-to", "2026-05-31");
    expect(page()).toContain("A share can't end before it starts.");
    expect($("confirm-add-split").disabled).toBe(true);
    await type("share-to", "");
    await press("confirm-add-split");
    expect(sent).toEqual([["POST", "/api/notes/n1/splits", { investorName: "New Nell", role: "lp", percentageBps: 1000, effectiveFrom: "2026-06-01" }]]);
  });

  it("can't be added without a first day", async () => {
    await card();
    await press("add-split-button");
    await type("investor-name", "New Nell");
    await type("percentage", "10");
    await type("share-from", "");
    expect($("confirm-add-split").disabled).toBe(true);
  });

  it("removing one ends it on the last day and deletes nothing", async () => {
    await card();
    await press("end-share-now");
    expect(field("share-last-day").value).toBe("2026-12-30");
    await type("share-last-day", "2026-10-31");
    expect(page()).toContain("A share can't end before it starts. It started Nov 1, 2026.");
    expect($("confirm-end-share").disabled).toBe(true);
    await type("share-last-day", "2026-12-15");
    await press("confirm-end-share");
    expect(sent).toEqual([["PATCH", "/api/note-splits/now", { effectiveTo: "2026-12-15" }]]);
  });

  it("a mistake is deleted only after saying what that does", async () => {
    await card();
    await press("end-share-now");
    await press("share-was-a-mistake");
    expect(sent).toEqual([]);
    expect(page()).toContain("Only do this if the share was entered by mistake.");
    await press("confirm-delete-share");
    expect(sent).toEqual([["DELETE", "/api/note-splits/now", undefined]]);
  });

  it("an undated share can be given its start date, and a refusal is shown", async () => {
    await card();
    await press("share-dates-old");
    expect($("confirm-share-dates").disabled).toBe(true);
    await type("share-from", "2026-03-01");
    refuse = "That would put the shares on this note at 120% on Mar 1, 2026.";
    await press("confirm-share-dates");
    expect(sent).toEqual([["PATCH", "/api/note-splits/old", { effectiveFrom: "2026-03-01", effectiveTo: null }]]);
    expect(toasts).toEqual([expect.objectContaining({ title: "Not saved", description: refuse })]);
    expect(field("share-from").value).toBe("2026-03-01");
  });
});

describe("the year-end page", () => {
  it("says which investor's share has no start date, links to its note, and counts a note once", async () => {
    const line = (noteId: string, noteNumber: string, effectiveFrom: string | null) => ({
      noteId, noteNumber, payerName: "P", noteYearInterestCents: 1, datedInterestCents: 1, percentageBps: 1, effectiveFrom, effectiveTo: null, investorShareCents: 1,
    });
    answers = {
      "/api/bookkeeping/1099": { taxYear: 2025, forms: [] },
      "/api/accounting/investor-income": {
        taxYear: 2025, totalInvestorInterestCents: 2,
        statements: [
          { investorName: "Uma", investorEmail: null, totalInterestCents: 1, perNote: [line("n1", "N-1", null)] },
          { investorName: "Cal", investorEmail: null, totalInterestCents: 1, perNote: [line("n2", "N-2", "2025-01-01"), line("n2", "N-2", "2025-06-01")] },
        ],
      },
    };
    await show(React.createElement(NotesTaxReadinessPage));
    const rows = [...document.body.querySelectorAll("tr")];
    const row = (name: string) => rows.find((r) => r.textContent?.includes(name))!;
    expect(row("Uma").textContent).toContain(`Note N-1: ${NO_START}`);
    expect(row("Uma").querySelector("a")!.getAttribute("href")).toBe("/notes/n1");
    expect(row("Cal").textContent).not.toContain("No start date");
    expect(row("Cal").querySelectorAll("td")[2].textContent).toBe("1");
  });
});
