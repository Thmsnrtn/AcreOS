// @vitest-environment jsdom
/**
 * Saying how much of a bought note's payment is escrow (2026-12-28): the note
 * page shows what is stated, or that nothing is; blank is saved as "not
 * stated", never as 0; an amount that can't be right is refused before it is
 * sent; and a refusal is shown in the server's words with the dialog open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: { title?: string }) => void toasts.push(t) }), toast: () => {} }));

import { PaymentEscrowEditor, paymentEscrowLine } from "../../client/src/components/notes/PaymentEscrowDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let sent: Array<{ method: string; path: string; body: unknown }> = [];
let reply = { status: 200, body: {} as unknown };

beforeEach(() => {
  sent = [];
  toasts.length = 0;
  reply = { status: 200, body: {} };
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ method: init?.method ?? "GET", path: String(url), body: JSON.parse(String(init?.body)) });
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
const field = () => document.getElementById("payment-escrow") as HTMLInputElement;
const save = () => document.body.querySelector<HTMLButtonElement>('[data-testid="button-save-payment-escrow"]')!;
async function open(paymentEscrowCents: number | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const note = { id: "n1", paymentAmountCents: 81_250, paymentEscrowCents };
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client }, React.createElement(PaymentEscrowEditor, { note }))); });
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="button-payment-escrow"]')!.click(); });
  await flush();
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press() {
  await act(async () => { save().click(); });
  await flush();
}

describe("the escrow in a bought note's payment, on the note page", () => {
  it.each([
    [null, "Escrow in it: not stated"],
    [0, "No escrow in it"],
    [20_000, "Includes $200.00 escrow"],
  ])("%s reads as '%s'", (paymentEscrowCents, line) => {
    expect(paymentEscrowLine({ paymentAmountCents: 81_250, paymentEscrowCents })).toBe(line);
  });

  it("saves the amount typed, from a field that starts empty when nothing is stated", async () => {
    await open(null);
    expect(document.body.querySelector('label[for="payment-escrow"]')).toBeTruthy();
    expect(field().value).toBe("");
    expect(save().disabled).toBe(true);
    await type("$200.00");
    await press();
    expect(sent).toEqual([{ method: "PATCH", path: "/api/notes/n1", body: { paymentEscrowCents: 20_000 } }]);
    expect(toasts).toEqual([{ title: "Saved", description: "Includes $200.00 escrow." }]);
    expect(field()).toBeNull();
  });

  it("blank goes back to 'not stated', and 0 is a different answer", async () => {
    await open(20_000);
    expect(field().value).toBe("200.00");
    await type("");
    await press();
    await open(20_000);
    await type("0");
    await press();
    expect(sent.map((s) => s.body)).toEqual([{ paymentEscrowCents: null }, { paymentEscrowCents: 0 }]);
  });

  it("an amount that can't be right is not sent", async () => {
    await open(null);
    await type("two hundred");
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Enter a dollar amount, such as 200.00.");
    expect(save().disabled).toBe(true);
    await type("812.51");
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("The escrow in the payment can't be more than the monthly payment.");
    expect(save().disabled).toBe(true);
    await type("812.50");
    expect(save().disabled).toBe(false);
    expect(sent).toEqual([]);
  });

  it("a refusal is shown in the server's words, with what was typed still there", async () => {
    reply = { status: 422, body: { error: "UNPROCESSABLE", message: "Only an owner or admin can change this. Nothing was changed.", statusCode: 422 } };
    await open(null);
    await type("200");
    await press();
    expect(toasts).toEqual([expect.objectContaining({ title: "Couldn't save", description: "Only an owner or admin can change this. Nothing was changed." })]);
    expect(field().value).toBe("200");
  });
});
