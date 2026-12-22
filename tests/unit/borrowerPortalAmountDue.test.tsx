// @vitest-environment jsdom
/**
 * Note hunt 2026-12-21, finding 4 — the portal's "Amount due".
 *
 * It showed, and charged, a full monthly payment however little was left on
 * the loan. It is the shared rule the autopay debit uses now, plus late fees
 * owed. Rendered through the real page, sign-in included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";

import BorrowerPortal from "../../client/src/pages/borrower-portal";
import { scheduledDebitAmountCents } from "../../server/services/achAutopay";

let container: HTMLDivElement;
let root: Root;
const posted: unknown[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  posted.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });

async function open(note: Record<string, unknown>, lateFeesOwedCents = 0) {
  const loan = {
    note: {
      id: 1, organizationId: 5, status: "active", originalPrincipal: "10000.00", currentBalance: "10000.00", interestRate: "12",
      termMonths: 24, monthlyPayment: "500.00", startDate: "2026-01-01T12:00:00.000Z", firstPaymentDate: "2026-02-01T12:00:00.000Z",
      nextPaymentDate: "2099-01-01T12:00:00.000Z", amortizationSchedule: [], autoPayEnabled: false, ...note,
    },
    payments: [],
    borrower: null,
    lenderName: null,
    servicing: { phase: "full" },
    lateFeesOwedCents,
    // (2026-12-21) The portal's answer is a fixed list of fields; these are on it.
    signedInEmail: "b@example.test",
    form1098Years: [],
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/borrower/payment") posted.push(JSON.parse(String(init?.body)));
    const body = String(url) === "/api/borrower/verify" ? loan : String(url) === "/api/borrower/payment" ? {} : [];
    const ok = ["/api/borrower/verify", "/api/borrower/payment"].includes(String(url));
    return { ok, status: ok ? 200 : 404, json: async () => body, text: async () => "" };
  }));
  const { hook } = memoryLocation({ path: "/portal/tok_1234567890" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async () => [] } } });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Router hook={hook}>
          <Route path="/portal/:accessToken" component={BorrowerPortal} />
        </Router>
      </QueryClientProvider>,
    ),
  );
  const email = container.querySelector<HTMLInputElement>('[data-testid="input-borrower-email"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(email, "b@example.test");
    email.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => container.querySelector<HTMLButtonElement>('[data-testid="button-verify-email"]')!.click());
  await settle();
}
const amount = () => container.querySelector('[data-testid="text-payment-amount"]')!.textContent;
const payButton = () => container.querySelector<HTMLButtonElement>('[data-testid="button-make-payment"]')!;

describe("the portal never asks for more than is owed", () => {
  it("an ordinary month shows the monthly payment", async () => {
    await open({});
    expect(amount()).toBe("$500.00");
  });

  it("the last payment is what is left plus a month's interest, and that is what Pay charges — the autopay debit's own number", async () => {
    await open({ currentBalance: "67.12" });
    expect(amount()).toBe("$67.79");
    act(() => payButton().click());
    await settle();
    expect(posted).toEqual([{ amount: 67.79 }]);
    expect(scheduledDebitAmountCents({ monthlyPayment: "500.00", currentBalance: "67.12", interestRate: "12" })).toBe(6_779);
  });

  it("late fees owed are added to it", async () => {
    await open({ currentBalance: "67.12" }, 2_500);
    expect(amount()).toBe("$92.79");
  });

  it("nothing left is nothing to pay: the button is off (an amount of 0 made the server charge a full payment)", async () => {
    await open({ currentBalance: "0.00", status: "paid_off" });
    expect(amount()).toBe("$0.00");
    expect(payButton().disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-testid="mobile-button-pay"]')!.disabled).toBe(true);
    // The empty-history card has its own Pay button; it charges nothing.
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="empty-payments-pay"]')!.click());
    await settle();
    expect(posted).toEqual([]);
  });
});
