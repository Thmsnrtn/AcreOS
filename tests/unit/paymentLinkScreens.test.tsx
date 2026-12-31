// @vitest-environment jsdom
/**
 * What the lender and the landlord see around a payment link: the amount before
 * it is made and after, the reason when it is refused, and no link left on
 * screen once a payment has turned it off.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../../client/src/lib/queryClient";
import { NotePaymentLink } from "../../client/src/components/finance/NotePaymentLink";

vi.mock("wouter", () => ({
  useSearch: () => "",
  useLocation: () => ["/rent-roll", () => undefined],
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useOrganization: () => ({ data: { onboardingData: { businessType: "buy_and_hold" } } }),
  useUserPermissions: () => ({ data: { role: "owner" } }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let answers: Record<string, { status?: number; body: unknown }>;
let calls: string[];
let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(id: string) {
  expect(byId(id), id).not.toBeNull();
  await act(async () => byId(id)!.click());
  await flush();
}
const render = async (el: React.ReactElement) => {
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: queryClient }, el)));
  await flush();
};

const DEFAULTS = queryClient.getDefaultOptions().queries;
beforeAll(() => {
  queryClient.setDefaultOptions({ queries: { ...DEFAULTS, retry: false } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterAll(() => {
  queryClient.setDefaultOptions({ queries: DEFAULTS });
  vi.unstubAllGlobals();
});
beforeEach(() => {
  answers = {};
  calls = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const key = `${(init?.method ?? "GET").toUpperCase()} ${String(input)}`;
    calls.push(key);
    const { status = 200, body } = answers[key] ?? { body: {} };
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
});

describe("the note's payment link", () => {
  const ASK = "GET /api/stripe/connect/payment-link/42/amount";
  const MAKE = "GET /api/stripe/connect/payment-link/42";
  const note = { id: 42, currentBalance: "10000.00", nextPaymentDate: "2027-01-01T00:00:00.000Z", status: "active" };

  it("shows what it will ask for, then the link and what it asks for", async () => {
    answers[ASK] = { body: { amountCents: 32_560, alreadyPaidCents: 20_000, lateFeesOwedCents: 2_560, refusal: null } };
    answers[MAKE] = { body: { paymentLink: "https://buy.example/1", amountCents: 32_560, reused: false } };
    await render(React.createElement(NotePaymentLink, { note }));
    expect(byId("text-payment-link-asks")?.textContent).toBe("$325.60");
    expect(container.textContent).toMatch(/\$200\.00 of this payment is already paid\. Includes \$25\.60 in late fees\./);
    expect(calls).not.toContain(MAKE);
    await click("button-generate-payment-link");
    expect(byId("text-payment-link")).toHaveProperty("value", "https://buy.example/1");
    expect(document.querySelector('label[for="text-payment-link"]')?.textContent).toBe("Payment link for $325.60");
    expect(byId("text-payment-link-catch-up")).toBeNull();
    expect(container.textContent).not.toMatch(/both amounts|picks one/i);
  });

  it("shows both amounts when the borrower is several payments behind, before and after the link is made", async () => {
    const catchUp = { installments: 3, amountCents: 152_500 };
    answers[ASK] = { body: { amountCents: 52_500, alreadyPaidCents: 0, lateFeesOwedCents: 2_500, catchUp, refusal: null } };
    answers[MAKE] = { body: { paymentLink: "https://app.example/pay-note/42-x", amountCents: 52_500, catchUp, reused: false } };
    await render(React.createElement(NotePaymentLink, { note }));
    expect(byId("text-payment-link-asks")?.textContent).toBe("$525.00");
    expect(byId("text-payment-link-catch-up")?.textContent).toBe("$1,525.00");
    expect(container.textContent).toMatch(/Or all 3 payments due.*The borrower picks one when they open the link\. ?Both include \$25\.00 in late fees\./);
    await click("button-generate-payment-link");
    expect(byId("text-payment-link")).toHaveProperty("value", "https://app.example/pay-note/42-x");
    expect(document.querySelector('label[for="text-payment-link"]')?.textContent).toBe("Payment link for $525.00 or $1,525.00");
    expect(container.textContent).toMatch(/It shows both amounts as they stand when it is opened\./);
  });

  it("takes the link off the screen once a payment has changed the note", async () => {
    answers[ASK] = { body: { amountCents: 50_000, alreadyPaidCents: 0, lateFeesOwedCents: 0, refusal: null } };
    answers[MAKE] = { body: { paymentLink: "https://buy.example/1", amountCents: 50_000, reused: false } };
    await render(React.createElement(NotePaymentLink, { note }));
    await click("button-generate-payment-link");
    expect(byId("text-payment-link")).not.toBeNull();
    await render(React.createElement(NotePaymentLink, { note: { ...note, currentBalance: "9550.00" } }));
    expect(byId("text-payment-link")).toBeNull();
  });

  it("says why no link can be made, and offers none", async () => {
    answers[ASK] = { body: { amountCents: null, refusal: { reason: "note_not_taking_payments", message: "This note is sold, so it isn't taking payments." } } };
    await render(React.createElement(NotePaymentLink, { note }));
    expect(byId("text-payment-link-refusal")?.textContent).toMatch(/This note is sold/);
    expect(byId("button-generate-payment-link")).toHaveProperty("disabled", true);
  });

  it("an amount that could not be read is an error, not a zero", async () => {
    answers[ASK] = { status: 500, body: { message: "boom" } };
    await render(React.createElement(NotePaymentLink, { note }));
    expect(byId("text-payment-link-asks")).toBeNull();
    expect(container.querySelector("button")?.textContent).toMatch(/try again|retry/i);
  });
});

describe("the page the borrower picks an amount on", () => {
  const path = "/pay-note/7-42-abc";
  const page = { kind: "choose", code: "7-42-abc", noteId: 42, lender: "Hill <b>Notes</b>", oneCents: 52_500, allCents: 152_500, changed: false } as const;
  const show = async (p: import("../../server/services/borrower/notePaymentChoicePage").ChoicePage) => {
    const { renderChoicePage } = await import("../../server/services/borrower/notePaymentChoicePage");
    const { status, html } = renderChoicePage(p);
    return { status, doc: new DOMParser().parseFromString(html, "text/html") };
  };

  it("offers two plain choices, and each button sends its own", async () => {
    const { status, doc } = await show(page);
    expect(status).toBe(200);
    expect(doc.querySelector("h1")?.textContent).toBe("Loan payment to Hill <b>Notes</b>");
    expect(doc.querySelectorAll("b")).toHaveLength(0);
    expect([...doc.querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["One payment", "Everything due now"]);
    const buttons = [...doc.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Pay $525.00", "Pay $1,525.00"]);
    const sent = buttons.map((b) => {
      const form = b.closest("form")!;
      expect([form.method, form.getAttribute("action")]).toEqual(["post", path]);
      return { shown: form.querySelector("input")?.value, [b.name]: b.value };
    });
    expect(sent).toEqual([{ shown: "52500", paying: "payment" }, { shown: "152500", paying: "catch_up" }]);
    // Nothing to type an amount into, and nothing that runs.
    expect(doc.querySelectorAll('input:not([type="hidden"]), script, a')).toHaveLength(0);
  });

  it("says when the amount has changed, and offers one button when one payment is due", async () => {
    const { status, doc } = await show({ ...page, allCents: null, changed: true });
    expect(status).toBe(409);
    expect(doc.querySelector('[role="alert"]')?.textContent).toMatch(/has changed.*No payment was taken/);
    expect(doc.querySelectorAll("button")).toHaveLength(1);
    expect(doc.body.textContent).toMatch(/This includes any late fees owed/);
  });

  it("a link that is off, or refused, offers no way to pay", async () => {
    for (const p of [{ kind: "gone" }, { kind: "refused", message: "Not <now>" }, { kind: "paid", lender: null }, { kind: "failed" }] as const) {
      const { doc } = await show(p);
      expect(doc.querySelectorAll("form, button"), p.kind).toHaveLength(0);
      expect(doc.querySelector("p")?.textContent).toBeTruthy();
    }
  });
});

describe("the rent link", () => {
  const LEASE = "aaaaaaaa-0000-4000-8000-000000000001";
  const LEDGER = `GET /api/leases/${LEASE}/ledger`;
  const ledger = (balanceCents: number) => ({
    body: {
      lease: { id: LEASE, propertyId: 42, unitLabel: null, startDate: "2026-01-01", endDate: null, monthlyRentCents: 140_000, rentDueDayOfMonth: 1, securityDepositCents: 0, isSection8: false, state: "TX", versionNumber: 1, status: "active" },
      charges: [{ id: "c1", chargedForMonth: "2026-11-01", dueDate: "2026-11-01", amountCents: 140_000, lateFeeCents: 0, paidCents: 140_000 - balanceCents, balanceCents, legalPosture: "late", lateFeeWaivedCents: 0, payments: [] }],
      unappliedPayments: [],
      totals: { totalDueCents: 140_000, totalPaidCents: 140_000 - balanceCents, totalBalanceCents: balanceCents, totalLateFeesCents: 0 },
    },
  });

  it("says what it asks for, and leaves the screen when the balance changes", async () => {
    answers["GET /api/leases"] = { body: { leases: [] } };
    answers["GET /api/late-fee-rules"] = { body: { rules: [] } };
    answers["GET /api/rent/late-fee-proposals"] = { body: { proposals: [] } };
    answers["GET /api/rent-charges/scheduled-preview"] = { body: { throughDate: "2026-12-21", leases: [], pastEnd: [], soldProperty: [] } };
    answers["GET /api/rent/aging"] = {
      body: { asOf: "2026-12-21", totalsByBucket: {}, charges: [{ id: "c1", lease_id: LEASE, lease_label: "12 Oak St", charged_for_month: "2026-11-01", due_date: "2026-11-01", amount_cents: 140_000, balance_cents: 140_000, late_fee_cents: 0, legal_posture: "late", days_overdue: 50 }] },
    };
    answers[LEDGER] = ledger(140_000);
    answers[`POST /api/leases/${LEASE}/rent-checkout`] = { body: { url: "https://checkout.example/1", amountCents: 140_000, reused: false } };
    const { default: RentRoll } = await import("../../client/src/pages/rent-roll");
    await render(React.createElement(RentRoll));
    await vi.waitFor(async () => { await flush(); expect(byId("button-open-ledger-c1")).not.toBeNull(); }, { timeout: 5_000 });
    await click("button-open-ledger-c1");
    await click("button-collect-rent");
    expect(byId("text-rent-link")?.textContent).toMatch(/^For \$1,400\.00, open for up to a day: https:\/\/checkout\.example\/1$/);

    answers[LEDGER] = ledger(40_000);
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/leases"] }); });
    await flush();
    expect(byId("text-rent-link")).toBeNull();
  });
});
