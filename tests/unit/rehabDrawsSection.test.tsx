// @vitest-environment jsdom
/**
 * The Draws section records the rehab's loan and says when an edit fails
 * (hunt 6, finding 6). It used to ask for a loan amount no screen could enter,
 * and a refused draw edit left the typed value on screen as if it were saved.
 * The real component against a fetch mock that keeps what it is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";

const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: { title?: string }) => { toasts.push(t); };
  return { toast, useToast: () => ({ toast }) };
});

import { DrawsSection } from "../../client/src/components/rehabs/draws-section";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// No waiting between retries of a failed load.
queryClient.setDefaultOptions({ ...queryClient.getDefaultOptions(), queries: { ...queryClient.getDefaultOptions().queries, retry: false } });

const baseDraw = {
  id: "d1", sequence: 1, label: "Draw 1 (25%)", pctOfLoan: "0.25", amountCents: 4_500_000, status: "planned",
  requestedAt: null, inspectionAt: "2026-10-28", fundedAt: null as string | null, inspectorName: "Ana", inspectorContact: null,
};
let state: { rehab: Record<string, unknown>; draws: Array<typeof baseDraw>; summary: Record<string, unknown> };
let refuse: { status: number; body: unknown } | null;
let answer: Partial<typeof baseDraw>;
let writes: Array<{ method: string; url: string; body: Record<string, unknown> }>;
let container: HTMLDivElement;
let root: Root;

const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) ?? null;
const box = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const field = (id: string) => {
  expect(container.querySelector(`label[for="${id}"]`), `label for ${id}`).not.toBeNull();
  return container.querySelector<HTMLInputElement>(`#${id}`)!;
};
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: HTMLElement | null) {
  expect(el, "element to click").not.toBeNull();
  await act(async () => { el!.click(); });
  await flush();
}
async function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function leave(el: HTMLInputElement) {
  await act(async () => { el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await flush();
}
async function mount() {
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(DrawsSection, { rehabId: "r1" }))); });
  await flush();
}

beforeEach(() => {
  state = {
    rehab: { lenderName: "Hard Money Co", lenderLoanCents: 18_000_000, lenderRateBps: 1150 },
    draws: [{ ...baseDraw }, { ...baseDraw, id: "d2", sequence: 2, label: "Rest", amountCents: 13_500_000 }],
    summary: { drawCount: 2, fundedCents: 0, remainingCents: 18_000_000, fundedPct: 0, dailyInterestCents: 1418 },
  };
  refuse = null;
  answer = {};
  writes = [];
  toasts.length = 0;
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method === "GET") return refuse && refuse.status === 500 ? json(refuse.body, 500) : json(state);
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "null"));
    writes.push({ method, url, body });
    if (refuse) return json(refuse.body, refuse.status);
    if (url === "/api/rehabs/r1") Object.assign(state.rehab, body);
    const d = state.draws.find((x) => url === `/api/draws/${x.id}`);
    if (d) Object.assign(d, body, answer);
    return json({ draw: d ?? {} });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the loan form", () => {
  beforeEach(() => {
    state.rehab = { lenderName: null, lenderLoanCents: null, lenderRateBps: null };
    state.draws = [];
    state.summary = { drawCount: 0, fundedCents: 0, remainingCents: null, fundedPct: 0, dailyInterestCents: null };
  });

  it("records the lender, the amount and the rate, and then the schedule can be made", async () => {
    await mount();
    expect(byId("rehab-loan-summary")?.textContent).toBe("Lender not recorded · loan amount not recorded · rate not recorded");
    expect((button("Split 25/50/25") as HTMLButtonElement).disabled).toBe(true);
    await click(button("Add loan details"));
    await type(field("rehab-lender-name"), "Hard Money Co");
    await type(field("rehab-loan-amount"), "$180,000");
    await type(field("rehab-loan-rate"), "11.5%");
    await click(button("Save"));
    expect(writes).toEqual([{ method: "PATCH", url: "/api/rehabs/r1", body: { lenderName: "Hard Money Co", lenderLoanCents: 18_000_000, lenderRateBps: 1150 } }]);
    expect(byId("rehab-loan-form")).toBeNull();
    expect(byId("rehab-loan-summary")?.textContent).toBe("Hard Money Co · $180,000 loan · 11.50% a year");
    expect((button("Split 25/50/25") as HTMLButtonElement).disabled).toBe(false);
  });

  it("will not save an amount or rate it can't read, or a $0 loan", async () => {
    await mount();
    await click(button("Add loan details"));
    for (const [id, bad] of [["rehab-loan-amount", "180k"], ["rehab-loan-amount", "0"], ["rehab-loan-rate", "11.125"], ["rehab-loan-rate", "prime"]] as const) {
      await type(field(id), bad);
      expect(field(id).getAttribute("aria-invalid"), `${id} ${bad}`).toBe("true");
      expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
      await type(field(id), "");
    }
    expect((button("Save") as HTMLButtonElement).disabled).toBe(false);
    expect(writes).toEqual([]);
  });
});

it("clearing the loan boxes sends 'not recorded', not $0, and the page says so", async () => {
  await mount();
  await click(button("Edit loan details"));
  expect([field("rehab-loan-amount").value, field("rehab-loan-rate").value]).toEqual(["180,000", "11.5"]);
  await type(field("rehab-lender-name"), " ");
  await type(field("rehab-loan-amount"), "");
  await type(field("rehab-loan-rate"), "");
  await click(button("Save"));
  expect(writes[0].body).toEqual({ lenderName: null, lenderLoanCents: null, lenderRateBps: null });
  expect(byId("rehab-loan-summary")?.textContent).toBe("Lender not recorded · loan amount not recorded · rate not recorded");
  expect(container.textContent).toContain("Needs the loan's rate");
});

it("a refused loan save keeps the form open with the server's reason", async () => {
  await mount();
  await click(button("Edit loan details"));
  refuse = { status: 400, body: { error: "bad_request", message: "This parcel can still be redeemed." } };
  await click(button("Save"));
  expect(byId("rehab-loan-form")?.querySelector('[role="alert"]')?.textContent).toBe("Not saved. This parcel can still be redeemed.");
});

describe("editing a draw", () => {
  it("clearing the inspection date and the inspector saves nothing recorded", async () => {
    await mount();
    await type(box("Inspection date for draw 1"), "");
    await leave(box("Inspection date for draw 1"));
    await type(box("Inspector for draw 1"), "");
    await leave(box("Inspector for draw 1"));
    expect(writes.map((w) => w.body)).toEqual([{ inspectionAt: null }, { inspectorName: null }]);
  });

  it("leaving a box unchanged saves nothing", async () => {
    await mount();
    for (const l of ["Amount", "Inspection date", "Funded date", "Inspector"]) await leave(box(`${l} for draw 1`));
    expect(writes).toEqual([]);
  });

  it("a failed edit says so and puts the saved value back", async () => {
    await mount();
    refuse = { status: 400, body: { error: "bad_request", message: "That funded date hasn't come yet." } };
    await type(box("Funded date for draw 1"), "2027-05-01");
    await leave(box("Funded date for draw 1"));
    // The app's own handler toasts a generic line first; one toast shows at a time, so the last is what is read.
    expect(toasts.at(-1)).toMatchObject({ title: "Draw 1 was not saved", description: "That funded date hasn't come yet." });
    expect(box("Funded date for draw 1").value).toBe("");
  });

  it("says when a funded date moved the status, and when the status cleared the date", async () => {
    await mount();
    answer = { status: "funded" };
    await type(box("Funded date for draw 1"), "2026-11-02");
    await leave(box("Funded date for draw 1"));
    expect(writes[0].body).toEqual({ fundedAt: "2026-11-02" });
    expect(toasts.map((t) => t.title)).toEqual(["Draw 1 is now marked funded"]);
    answer = { status: "inspected" };
    await type(box("Funded date for draw 1"), "");
    await leave(box("Funded date for draw 1"));
    expect(toasts[1].title).toBe("Draw 1 is now marked inspected");
  });

  it("an amount can be corrected, and draws that don't add up to the loan are said", async () => {
    await mount();
    expect(byId("draws-differ-from-loan")).toBeNull();
    await type(box("Amount for draw 1"), "40,000");
    await leave(box("Amount for draw 1"));
    expect(writes[0].body).toEqual({ amountCents: 4_000_000 });
    expect(byId("draws-differ-from-loan")?.textContent).toMatch(/add up to \$175,000 and the loan is \$180,000/);
    await type(box("Amount for draw 1"), "forty");
    await leave(box("Amount for draw 1"));
    expect(writes).toHaveLength(1);
    expect(box("Amount for draw 1").value).toBe("40,000");
  });
});

it("a draw can be added, but not for more than the loan", async () => {
  await mount();
  await click(byId("button-add-draw"));
  await type(field("new-draw-label"), "Framing complete");
  await type(field("new-draw-amount"), "200,000");
  expect(byId("add-draw-form")?.textContent).toContain("That is more than the $180,000 loan.");
  expect((button("Save draw") as HTMLButtonElement).disabled).toBe(true);
  await type(field("new-draw-amount"), "45,000");
  await click(button("Save draw"));
  expect(writes).toEqual([{ method: "POST", url: "/api/rehabs/r1/draws", body: { label: "Framing complete", amountCents: 4_500_000, pctOfLoan: 0.25 } }]);
});

it("shows cents on the daily interest", async () => {
  await mount();
  expect(container.textContent).toContain("Daily interest$14.18");
});

it("a schedule that fails to load says so instead of disappearing", async () => {
  refuse = { status: 500, body: { error: "internal" } };
  await mount();
  expect(container.textContent).toContain("Couldn't load the draws");
});
