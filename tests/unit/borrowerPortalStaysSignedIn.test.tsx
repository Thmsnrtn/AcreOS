// @vitest-environment jsdom
/**
 * Borrower portal hunt 2026-12-21, findings 2, 3 and 5, through the real page.
 *
 * Nothing in the client called GET /api/borrower/session. So late fees never
 * showed, and a borrower coming back from paying by card was asked to sign in
 * with no word about the payment. Dates were formatted in the viewer's zone,
 * so every due date west of UTC was a day early and a payment read "past due"
 * on its due date. And a Form 1098 was offered for five years, always.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { BorrowerPortalLoan } from "@shared/notes/borrowerPortalView";

// The page is loaded by a viewer west of UTC. A date formatter is built once,
// when its module loads, so changing the zone inside a test cannot reach one
// that forgot to name UTC.
const originalZone = vi.hoisted(() => {
  const at = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  return at;
});

import BorrowerPortal from "../../client/src/pages/borrower-portal";

const LINK = "tok_1234567890";
let container: HTMLDivElement;
let root: Root;
let calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }>;
let session: BorrowerPortalLoan | null;
let sessionReads: number;
let sessionDown: boolean;
/** Set: what the server answers when it is asked about a payment. */
let verifyAnswer: { status: number; body: unknown } | null;
let autopay: Record<string, unknown> | null;

const loan = (over: Partial<BorrowerPortalLoan> = {}, note: Partial<BorrowerPortalLoan["note"]> = {}): BorrowerPortalLoan => ({
  note: {
    id: 1, status: "active", originalPrincipal: "10000.00", currentBalance: "10000.00", interestRate: "12", termMonths: 24,
    monthlyPayment: "500.00", gracePeriodDays: 10, startDate: "2026-12-01T00:00:00.000Z", nextPaymentDate: "2099-01-01T00:00:00.000Z",
    maturityDate: "2028-12-01T00:00:00.000Z",
    amortizationSchedule: [{ paymentNumber: 1, dueDate: "2027-01-01T00:00:00.000Z", payment: 500, principal: 400, interest: 100, balance: 9600, status: "pending" }],
    autoPayEnabled: false, property: null, ...note,
  },
  payments: [], borrower: { firstName: "Ana", lastName: "Ruiz" }, lenderName: "Mesa Land", servicing: { phase: "full" },
  lateFeesOwedCents: 0, amountDue: { paymentCents: 50_000, alreadyPaidCents: 0, catchUp: null }, signedInEmail: "ana@example.test", form1098Years: [], ...over,
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  calls = [];
  session = null;
  sessionReads = 0;
  sessionDown = false;
  verifyAnswer = null;
  autopay = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method ?? "GET", headers, body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (url === "/api/borrower/session") {
      sessionReads++;
      if (sessionDown) return reply(503, {});
      return session ? reply(200, session) : reply(401, {});
    }
    if (url === "/api/borrower/autopay" && autopay) return reply(200, autopay);
    if (url === "/api/borrower/verify-payment") {
      if (verifyAnswer) return reply(verifyAnswer.status, verifyAnswer.body);
      // The payment is on the books once the server has confirmed it.
      session = loan({}, { currentBalance: "9600.00" });
      return reply(200, { success: true });
    }
    if (url === "/api/borrower/logout") return reply(200, {});
    return reply(404, {});
  }));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
  process.env.TZ = originalZone;
});

const settle = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); });
const at = (id: string) => container.querySelector(`[data-testid="${id}"]`);

async function open(search = "") {
  window.history.replaceState({}, "", `/portal/${LINK}${search}`);
  const { hook } = memoryLocation({ path: `/portal/${LINK}` });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async () => [] } } });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Router hook={hook}><Route path="/portal/:accessToken" component={BorrowerPortal} /></Router>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

describe("a borrower who is still signed in is not asked again", () => {
  it("opens on the loan, with late fees in the amount due, and asks for the session by this link", async () => {
    session = loan({ lateFeesOwedCents: 2_500, amountDue: { paymentCents: 52_500, alreadyPaidCents: 0, catchUp: null } });
    await open();
    expect(at("input-borrower-email")).toBeNull();
    expect(at("text-payment-amount")!.textContent).toBe("$525.00");
    expect(at("text-late-fees-owed")!.textContent).toContain("25.00");
    expect(calls.find((c) => c.url === "/api/borrower/session")!.headers["x-borrower-link"]).toBe(LINK);
  });

  // 2026-12-23: the statement email's link carried a parameter nothing read.
  it("the statement email's link opens on Statements, a plain visit on the payments", async () => {
    session = loan();
    await open("?statement=stmt-1");
    expect(at("tab-statements")!.getAttribute("data-state")).toBe("active");
    act(() => root.unmount());
    root = createRoot(container);
    await open();
    expect(at("tab-history")!.getAttribute("data-state")).toBe("active");
  });

  it("with no session, the sign-in form", async () => {
    await open();
    expect(at("input-borrower-email")).not.toBeNull();
  });

  it("signing out closes the session and goes back to the form", async () => {
    session = loan();
    await open();
    act(() => (at("button-sign-out") as HTMLButtonElement).click());
    await settle();
    expect(calls.some((c) => c.url === "/api/borrower/logout" && c.method === "POST")).toBe(true);
    expect(at("input-borrower-email")).not.toBeNull();
  });
});

describe("back from paying by card", () => {
  it("stays signed in, says what happened, and shows the balance after the payment", async () => {
    session = loan();
    await open("?payment=success&session_id=cs_1");
    expect(at("input-borrower-email")).toBeNull();
    expect(calls.find((c) => c.url === "/api/borrower/verify-payment")!.body).toEqual({ sessionId: "cs_1" });
    expect(container.textContent).toContain("Payment successful! Your payment has been recorded.");
    expect(at("text-balance")!.textContent).toBe("$9,600.00");
    expect(sessionReads).toBe(2);
    // It used to reload the page two seconds later, which signed them out.
    await act(async () => { await new Promise((r) => setTimeout(r, 2_100)); });
    expect(container.textContent).toContain("Payment successful!");
    expect(at("text-balance")).not.toBeNull();
  }, 10_000);

  // 2026-12-28: the page added its own sentence, so "No card was charged" ran into "If you were charged…".
  it("when Stripe couldn't be asked, the server's answer is the whole answer", async () => {
    session = loan();
    const message = "We can't tell yet whether it went through. Please don't pay again.";
    verifyAnswer = { status: 503, body: { error: "PAYMENT_UNCONFIRMED", message } };
    await open("?payment=success&session_id=cs_1");
    expect(container.textContent).toContain(message);
    expect(container.textContent).not.toContain("If you were charged");
  });

  it("when the session has ended, the form says why they are here", async () => {
    await open("?payment=success&session_id=cs_1");
    expect(at("input-borrower-email")).not.toBeNull();
    expect(container.textContent).toContain("Sign in again to see the result of your payment");
  });
});

describe("autopay on a Stripe account the lender disconnected", () => {
  it("reads as stopped, and the old bank authorization can be withdrawn", async () => {
    session = loan({}, { autoPayEnabled: true });
    autopay = {
      autopayEnabled: false, nextPaymentDate: null, achAvailable: false, achUnavailableMessage: null, authorization: null, statusMessage: "Autopay has stopped.",
      mandate: { armed: false, accountDisconnected: true, status: "active", bankName: null, accountLast4: "6789", maxAmountCents: null, scheduleDescription: null, agreedAt: null },
    };
    await open();
    expect(at("text-autopay-status")!.textContent).toBe("Stopped");
    expect(at("text-autopay-help")!.textContent).toBe("Autopay has stopped.");
    expect(at("switch-autopay")!.getAttribute("aria-checked")).toBe("false");
    act(() => (at("button-withdraw-autopay") as HTMLButtonElement).click());
    await settle();
    expect(calls.find((c) => c.url === "/api/borrower/autopay" && c.method === "POST")!.body).toEqual({ enabled: false });
  });
});

describe("when the session could not be read", () => {
  it("says so instead of saying they are signed out, and trying again opens the loan", async () => {
    session = loan();
    sessionDown = true;
    await open("?payment=success&session_id=cs_1");
    expect(at("borrower-session-read-error")!.textContent).toContain("couldn't check whether you are still signed in");
    expect(at("input-borrower-email")).not.toBeNull();
    sessionDown = false;
    act(() => (at("borrower-session-read-error")!.querySelector("button") as HTMLButtonElement).click());
    await settle();
    expect(at("borrower-session-read-error")).toBeNull();
    expect(at("text-balance")!.textContent).toBe("$9,600.00");
  });

  it("signed out is not an error", async () => {
    await open();
    expect(at("borrower-session-read-error")).toBeNull();
  });
});

describe("dates are the calendar day that is stored, in every zone", () => {
  for (const zone of ["America/Los_Angeles", "America/Chicago", "UTC", "Pacific/Auckland"]) {
    it(zone, async () => {
      process.env.TZ = zone;
      session = loan({}, { nextPaymentDate: "2027-01-01T00:00:00.000Z" });
      await open();
      expect(container.textContent).toContain("Due January 1, 2027");
      expect(container.textContent).toContain("Dec 1, 2026"); // start date
      expect(container.textContent).toContain("Dec 1, 2028"); // maturity
      const tab = at("tab-schedule") as HTMLButtonElement;
      act(() => { tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); tab.click(); });
      await settle();
      expect(at("schedule-row-1")!.textContent).toContain("Jan 1, 2027");
    });
  }

  it("a payment is due today all of its due date, and past due the day after", async () => {
    process.env.TZ = "America/Chicago";
    session = loan({}, { nextPaymentDate: "2027-01-01T00:00:00.000Z" });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T05:30:00.000Z") }); // Jan 1, 11:30pm
    await open();
    expect(at("badge-payment-status")!.textContent).toBe("Due today");
    act(() => root.unmount());
    root = createRoot(container);
    vi.setSystemTime(new Date("2027-01-02T06:30:00.000Z")); // Jan 2, 12:30am
    await open();
    expect(at("badge-payment-status")!.textContent).toBe("1 day past due");
  });
});

describe("a Form 1098 is offered only when the lender has issued one", () => {
  const openStatements = async () => {
    act(() => (at("button-download-statement") as HTMLButtonElement).click());
    await settle();
  };
  it("none issued: says so, offers none", async () => {
    session = loan();
    await open();
    await openStatements();
    expect(document.querySelector('[data-testid="text-no-1098-issued"]')!.textContent).toContain("Mesa Land hasn't issued a Form 1098");
  });
  it("one issued: the option is there and the note is not", async () => {
    session = loan({ form1098Years: [2025] });
    await open();
    await openStatements();
    expect(document.querySelector('[data-testid="text-no-1098-issued"]')).toBeNull();
  });
});
