// @vitest-environment jsdom
/**
 * Note hunt 2026-12-21, finding 4 — the portal's "Amount due".
 *
 * It showed, and charged, a full monthly payment however little was left on
 * the loan. It is the shared rule the autopay debit uses now, plus late fees
 * owed. Rendered through the real page, sign-in included.
 *
 * (2026-12-22) The server works the amounts out now, because they need the
 * payments already made and the lender's calendar day. The page is served the
 * real function's answer here, and a borrower behind by several payments is
 * offered one payment and all of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";

import BorrowerPortal from "../../client/src/pages/borrower-portal";
import { portalAmountDue } from "../../server/services/borrower/portalAmountDue";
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

const TODAY = new Date("2026-12-22T00:00:00.000Z");
const partPayment = (amount: string, interestAmount: string, dueDate: string) => ({
  id: 1, status: "completed", paymentMethod: "card", dueDate: new Date(dueDate), amount, interestAmount,
});

async function open(note: Record<string, unknown>, lateFeesOwedCents = 0, ledger: ReturnType<typeof partPayment>[] = [], phase = "full", autopay: object | null = null) {
  const full = {
      id: 1, organizationId: 5, status: "active", originalPrincipal: "10000.00", currentBalance: "10000.00", interestRate: "12",
      termMonths: 24, monthlyPayment: "500.00", startDate: "2026-01-01T12:00:00.000Z", firstPaymentDate: "2026-02-01T12:00:00.000Z",
      nextPaymentDate: "2099-01-01T12:00:00.000Z", amortizationSchedule: [], autoPayEnabled: false, ...note,
  };
  const loan = {
    note: full,
    payments: [],
    borrower: null,
    lenderName: null,
    servicing: { phase, paymentsThroughPortalUntil: "2026-12-01" },
    lateFeesOwedCents,
    amountDue: portalAmountDue({ ...full, nextPaymentDate: new Date(full.nextPaymentDate) }, ledger, lateFeesOwedCents, TODAY),
    // (2026-12-21) The portal's answer is a fixed list of fields; these are on it.
    signedInEmail: "b@example.test",
    form1098Years: [],
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/borrower/payment") posted.push(JSON.parse(String(init?.body)));
    const body = String(url) === "/api/borrower/verify" ? loan : String(url) === "/api/borrower/payment" ? {} : String(url) === "/api/borrower/autopay" ? autopay : [];
    const ok = ["/api/borrower/verify", "/api/borrower/payment", ...(autopay ? ["/api/borrower/autopay"] : [])].includes(String(url));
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
  return { full, loan };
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
    // (2026-12-28) The page names which amount it is paying, so the server can
    // check it is still the amount due.
    expect(posted).toEqual([{ amount: 67.79, paying: "payment" }]);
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

describe("the payment grew past what the borrower authorized (2027-01-01)", () => {
  const autopay = (overAuthorization: boolean) => ({
    autopayEnabled: true, mandate: { armed: true, accountLast4: "6789", accountDisconnected: false },
    achAvailable: true, authorization: null, scheduledDebitCents: 50_000, overAuthorization,
    statusMessage: overAuthorization ? "Autopay can't take your payment." : "Autopay is on.",
  });
  const text = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;

  it("the page stops saying autopay will take it, and asks the borrower to pay", async () => {
    await open({ autoPayEnabled: true }, 0, [], "full", autopay(true));
    expect(text("text-autopay-over-authorization")).toContain("Please pay it yourself.");
    expect(text("text-autopay-status")).toBe("Not taking this payment");
    expect(container.textContent).not.toContain("we'll debit your");
    expect(payButton().textContent).toBe("Pay now");
  });

  it("within it, autopay still shows as on", async () => {
    await open({ autoPayEnabled: true }, 0, [], "full", autopay(false));
    expect(text("text-autopay-over-authorization")).toBeNull();
    expect(text("text-autopay-status")).toBe("Enabled");
    expect(container.textContent).toContain("we'll debit your account ending 6789");
    expect(payButton().textContent).toBe("Pay early");
  });
});

const catchUpText = () => container.querySelector('[data-testid="text-catch-up"]')?.textContent ?? null;
const catchUpButton = () => container.querySelector<HTMLButtonElement>('[data-testid="button-pay-catch-up"]');

describe("a borrower behind by several payments sees one payment and all of them", () => {
  // October, November and December are due; January is not.
  const behind = { nextPaymentDate: "2026-10-15T00:00:00.000Z" };

  it("both amounts, late fees in each, and each button charges its own", async () => {
    await open(behind, 2_500);
    expect(amount()).toBe("$525.00");
    expect(container.textContent).toContain("One payment");
    expect(catchUpText()).toBe("3 payments are due: $1,525.00 brings this loan up to date.");
    expect(catchUpButton()!.textContent).toBe("Pay all 3: $1,525.00");
    act(() => catchUpButton()!.click());
    await settle();
    act(() => payButton().click());
    await settle();
    expect(posted).toEqual([{ amount: 1525, paying: "catch_up" }, { amount: 525, paying: "payment" }]);
  });

  it("one payment due is one amount", async () => {
    await open({ nextPaymentDate: "2026-12-15T00:00:00.000Z" });
    expect(container.textContent).toContain("Amount due");
    expect(catchUpText()).toBeNull();
    expect(catchUpButton()).toBeNull();
  });

  it("money already paid toward the oldest payment comes off both amounts, and is named", async () => {
    await open(behind, 0, [partPayment("200.00", "100.00", "2026-10-15T00:00:00.000Z")]);
    expect(amount()).toBe("$300.00");
    expect(container.querySelector('[data-testid="text-already-paid"]')!.textContent).toBe("$200.00 already paid toward it");
    expect(catchUpText()).toContain("$1,300.00");
  });

  it("after the lender's payment period ended, neither button charges", async () => {
    await open(behind, 0, [], "ended");
    expect(payButton().disabled).toBe(true);
    expect(catchUpButton()!.disabled).toBe(true);
  });

  // (2026-12-28) A late fee recorded while the page was open used to be taken
  // out of the catch-up payment, which then left the last installment unpaid.
  it("the amount changed since the page was opened: no card page, the new amount is shown, and only a second click pays it", async () => {
    const { full, loan } = await open(behind);
    expect(catchUpText()).toContain("$1,500.00");
    const nowOwed = {
      ...loan,
      lateFeesOwedCents: 2_500,
      amountDue: portalAmountDue({ ...full, nextPaymentDate: new Date(full.nextPaymentDate) }, [], 2_500, TODAY),
    };
    const asked: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === "/api/borrower/payment") {
        asked.push(JSON.parse(String(init?.body)));
        return { ok: false, status: 409, json: async () => ({ error: "AMOUNT_DUE_CHANGED", message: "changed" }) };
      }
      return { ok: true, status: 200, json: async () => (String(url) === "/api/borrower/session" ? nowOwed : []), text: async () => "" };
    }));
    act(() => catchUpButton()!.click());
    await settle();
    expect(asked).toEqual([{ amount: 1500, paying: "catch_up" }]);
    expect(catchUpText()).toBe("3 payments are due: $1,525.00 brings this loan up to date.");
    expect(container.textContent).toContain("no card was charged");
    act(() => catchUpButton()!.click());
    await settle();
    expect(asked[1]).toEqual({ amount: 1525, paying: "catch_up" });
  });
});
