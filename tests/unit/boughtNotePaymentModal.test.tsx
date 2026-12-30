// @vitest-environment jsdom
/**
 * "Record payment" on a bought note, the real dialog (hunt 3, N1 and N2):
 * held funds can only be applied for what is drawn, a bounce says what is due
 * now, and when the server can't tell what the note was paid through before the
 * bounced payment the dialog asks for that date and sends it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toasts = vi.hoisted(() => [] as Array<{ title: string; description?: string; variant?: string }>);
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: (typeof toasts)[number]) => void toasts.push(t) }) }));
vi.mock("../../client/src/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode }) =>
    React.createElement(
      "select",
      { value, onChange: (e: React.ChangeEvent<HTMLSelectElement>) => onValueChange(e.target.value) },
      React.createElement("option", { value: "" }, "—"),
      children,
    ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => React.createElement("option", { value }, children),
}));

import { NoteRecordPaymentModal } from "../../client/src/components/note-record-payment-modal";
import type { AcquiredNote } from "../../client/src/pages/note-detail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOTE = { id: "n1", noteNumber: "N-1", payerName: "Ada Reyes", currentBalanceCents: 5_000_000, unappliedBalanceCents: 40_000, status: "performing" } as AcquiredNote;
const row = (id: string, paymentType: string, principalCents: number, unappliedCents = 0) => ({
  id, noteId: "n1", paymentDate: "2026-11-01", principalCents, interestCents: 0, escrowCents: 0, lateFeeCents: 0, unappliedCents, paymentType, originalPaymentId: null,
});
const PAYMENTS = { payments: [row("pay-1", "payoff", 5_000_000), row("pay-2", "unapplied_apply", 40_000, -40_000)] };

let root: Root;
let container: HTMLDivElement;
const posts: Array<Record<string, unknown>> = [];
let replies: Array<{ status: number; body: unknown }> = [];

beforeEach(async () => {
  posts.length = 0;
  toasts.length = 0;
  replies = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    let reply: { status: number; body: unknown } = { status: 200, body: PAYMENTS };
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      reply = replies.shift() ?? { status: 201, body: {} };
    }
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(NoteRecordPaymentModal, { open: true, onOpenChange: () => {}, note: NOTE })));
  });
  await flush();
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function choose(option: string) {
  const el = [...document.body.querySelectorAll<HTMLSelectElement>("select")].find((s) => [...s.options].some((o) => o.value === option))!;
  expect(el, `a list offering ${option}`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, option);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(document.body.querySelector(`label[for="${id}"]`), `a label for ${id}`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = () => document.body.querySelector<HTMLButtonElement>('[data-testid="record-payment-submit"]')!;
const press = async () => {
  await act(async () => { submit().click(); });
  await flush();
};

describe("the record-payment dialog on a bought note", () => {
  it("held funds: amounts that don't match the draw can't be recorded, and it says why", async () => {
    await choose("unapplied_apply");
    await type("apply-from", "400");
    await type("b-principal", "4000");
    expect(submit().disabled).toBe(true);
    expect(document.body.textContent).toContain("You are drawing $400.00, but principal, interest, escrow and late fee add up to $4,000.00. They must match.");
    await type("b-principal", "300");
    await type("b-interest", "100");
    expect(submit().disabled).toBe(false);
    await press();
    expect(posts).toEqual([expect.objectContaining({ unappliedCents: -40_000, principalCents: 30_000, interestCents: 10_000 })]);
  });

  it("says when a payment will close the note, and that it did", async () => {
    const says = () => document.body.querySelector('[data-testid="record-payment-closes-note"]')?.textContent;
    replies = [{ status: 201, body: { nextPaymentDate: null, status: "paid_off" } }];
    await type("b-principal", "49999.99");
    expect(says()).toBeUndefined();
    await type("b-principal", "50000");
    expect(says()).toBe("This clears the balance, so the note will be marked paid off.");
    await press();
    expect(posts).toEqual([expect.objectContaining({ paymentType: "regular", principalCents: 5_000_000 })]);
    expect(toasts).toEqual([{ title: "Payment recorded", description: "Regular payment logged. The note is now paid off." }]);
  });

  // 2026-12-28: "Apply held funds" (pay-2) used to be left out of this list, so
  // a part payment that bounced after it was applied could not be recorded.
  it("a bounce says which payment is due now, and names a held-funds entry by what it drew", async () => {
    replies = [{ status: 201, body: { nextPaymentDate: "2026-11-01" } }];
    await choose("nsf_reversal");
    expect(document.body.querySelector('option[value="pay-2"]')?.textContent).toBe("2026-11-01 · $400.00 · held funds applied");
    await choose("pay-1");
    await press();
    expect(posts[0]).toMatchObject({ paymentType: "nsf_reversal", originalPaymentId: "pay-1" });
    expect(posts[0]).not.toHaveProperty("paidThroughDate");
    expect(toasts).toEqual([{ title: "Bounced payment reversed", description: expect.stringMatching(/next payment due is now Nov 1, 2026/) }]);
  });

  it("taking back held funds says the money is held again, not that a payment bounced", async () => {
    replies = [{ status: 201, body: { nextPaymentDate: "2026-11-01" } }];
    await choose("nsf_reversal");
    expect(document.body.textContent).toContain('reverse the "Apply held funds" entry first');
    await choose("pay-2");
    expect(document.body.textContent).toContain("The money goes back to held funds and comes off the loan.");
    await press();
    expect(posts[0]).toMatchObject({ paymentType: "nsf_reversal", originalPaymentId: "pay-2" });
    expect(toasts).toEqual([{ title: "Held funds put back", description: "$400.00 is held again. The next payment due is now Nov 1, 2026." }]);
  });

  it("when the server can't tell what the note was paid through, it asks for the date and sends it", async () => {
    replies = [
      { status: 400, body: { error: "BAD_REQUEST", message: "records don't show", details: { needs: "paidThroughDate" }, statusCode: 400 } },
      { status: 201, body: { nextPaymentDate: "2026-11-01" } },
    ];
    await choose("nsf_reversal");
    await choose("pay-1");
    expect(document.getElementById("paid-through")).toBeNull();
    await press();
    expect(document.body.textContent).toContain("Nothing was recorded.");
    expect(submit().disabled).toBe(true);
    await type("paid-through", "2026-10-01");
    expect(submit().disabled).toBe(false);
    await press();
    expect(posts[1]).toMatchObject({ originalPaymentId: "pay-1", paidThroughDate: "2026-10-01" });
    expect(toasts).toHaveLength(1);
  });
});
