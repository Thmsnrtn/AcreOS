// @vitest-environment jsdom
/**
 * Taking back a payment recorded by hand, from the payment list: the REAL row
 * cell and dialog with the REAL `useReversePayment` hook over a mocked fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Payment } from "@shared/schema";
import { PaymentStatusCell, ReversePaymentDialog } from "../../client/src/components/reverse-payment";
import { useReversePayment } from "../../client/src/hooks/use-payments";

const row = (over: Partial<Payment> = {}) =>
  ({ id: 42, amount: "500.00", status: "completed", paymentDate: "2020-11-03T18:00:00.000Z", transactionId: "op:7:abcdefgh-1", failureReason: null, ...over }) as unknown as Payment;

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;

function Harness({ payment, may, ledger }: { payment: Payment; may: boolean; ledger: Payment[] }) {
  const [open, setOpen] = useState(false);
  const reversePayment = useReversePayment();
  return (
    <>
      <PaymentStatusCell payment={payment} ledger={ledger} onReverse={may ? () => setOpen(true) : undefined} />
      {open && <ReversePaymentDialog payment={payment} reversePayment={reversePayment} onClose={() => setOpen(false)} />}
    </>
  );
}
const show = (payment: Payment, may = true, ledger: Payment[] = [payment]) =>
  act(async () => root.render(<QueryClientProvider client={client}><Harness payment={payment} may={may} ledger={ledger} /></QueryClientProvider>));
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.body.querySelector<T>(`[data-testid="${id}"]`);
const click = (id: string) => act(async () => { $(id)!.click(); await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Radix measures the radio's bubble input; jsdom has no ResizeObserver.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("reversing a payment from the list", () => {
  it("is offered on a completed payment recorded by hand, and on nothing else", async () => {
    await show(row());
    expect($("button-reverse-payment-42")!.getAttribute("aria-label")).toBe("Reverse the $500.00 payment received Nov 3, 2020");
    for (const [payment, may] of [
      [row({ transactionId: "cs_live_123" }), true],
      [row({ transactionId: null }), true],
      [row({ status: "reversed" }), true],
      [row({ status: "reversed", transactionId: "op:7:abcdefgh-1:reversed", amount: "-500.00" }), true],
      [row(), false],
    ] as const) {
      await show(payment, may);
      expect($("button-reverse-payment-42"), `${payment.transactionId} ${payment.status} ${may}`).toBeNull();
    }
  });

  it("names the amount and the day, wants a reason, then sends it and closes", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 43 }), { status: 201, headers: { "Content-Type": "application/json" } }));
    const refreshed = vi.spyOn(client, "invalidateQueries");
    await show(row());
    await click("button-reverse-payment-42");
    const dialog = $("dialog-reverse-payment")!.textContent!;
    expect(dialog).toContain("$500.00 received Nov 3, 2020");
    expect($("text-reverse-prior-year")!.textContent).toContain("Form 1098 for 2020");
    expect($<HTMLButtonElement>("button-confirm-reverse-payment")!.disabled).toBe(true);
    for (const reason of ["bounced", "entered_by_mistake"]) {
      expect(document.querySelector(`label[for="reverse-payment-${reason}"]`)).not.toBeNull();
    }
    await click("radio-reverse-bounced");
    await click("button-confirm-reverse-payment");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect([String(url), init.method, JSON.parse(String(init.body))]).toEqual([
      expect.stringMatching(/\/api\/payments\/42\/reverse$/), "POST", { reason: "bounced" },
    ]);
    expect($("dialog-reverse-payment")).toBeNull();
    expect(refreshed.mock.calls.map(([f]) => f?.queryKey?.[0])).toEqual(expect.arrayContaining(["/api/payments", "/api/notes"]));
  });

  it("a refusal is shown in the server's own words and the dialog stays open", async () => {
    const message = "A later payment was recorded on this note.";
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "LATER_PAYMENT_RECORDED", message, statusCode: 409 }), { status: 409, headers: { "Content-Type": "application/json" } }));
    await show(row());
    await click("button-reverse-payment-42");
    await click("radio-reverse-entered_by_mistake");
    await click("button-confirm-reverse-payment");
    expect($("text-reverse-refused")!.textContent).toBe(message);
    expect($("text-reverse-refused")!.getAttribute("role")).toBe("alert");
  });

  it("a card payment whose dispute was lost can be taken off, once, and nothing is asked about why", async () => {
    const lost = row({ transactionId: "cs_live_1", disputeId: "dp_1", disputeStatus: "lost", disputeAmountCents: 20_000, disputeClosedAt: "2020-12-08T18:00:00.000Z" as unknown as Date });
    for (const disputeStatus of ["needs_response", "won"]) {
      await show(row({ ...lost, disputeStatus }));
      expect($("button-reverse-payment-42"), disputeStatus).toBeNull();
    }
    await show(lost, false);
    expect($("button-reverse-payment-42")).toBeNull();
    await show(lost, true, [lost, row({ id: 43, amount: "-200.00", transactionId: "cs_live_1::refund::dp_1" })]);
    expect($("button-reverse-payment-42")).toBeNull();
    expect(container.textContent).toContain("Dispute lost, taken off");

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 43 }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await show(lost, true, [lost, row({ id: 44, amount: "-300.00", transactionId: "cs_live_1::refund::re_1" })]);
    expect($("button-reverse-payment-42")!.textContent).toBe("Take it off");
    await click("button-reverse-payment-42");
    const dialog = $("dialog-reverse-payment")!.textContent!;
    expect(dialog).toContain("their bank took $200.00 back from your Stripe account");
    expect(dialog).toContain("due date stays where it is");
    expect($("radio-reverse-bounced")).toBeNull();
    expect($("text-reverse-prior-year")!.textContent).toContain("Form 1098 for 2020");
    expect($("button-confirm-reverse-payment")!.textContent).toBe("Take off $200.00");
    await click("button-confirm-reverse-payment");
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ reason: "dispute_lost" });
    expect($("dialog-reverse-payment")).toBeNull();
  });

  it("the note's phone list and table both offer it, to the roles that may record a payment", () => {
    const page = readFileSync("client/src/pages/finance.tsx", "utf8");
    expect(page.match(/<PaymentStatusCell\s+payment=\{payment\}\s+ledger=\{payments \?\? \[\]\}\s+onReverse=\{mayRecordPayment \? \(\) => setReversingPayment\(payment\) : undefined\}/g)).toHaveLength(2);
    expect(page).toMatch(/\{reversingPayment && \(\s*<ReversePaymentDialog/);
  });
});
