// @vitest-environment jsdom
/**
 * Charging a part month on the REAL Rent roll page: from Rent due, from the
 * lease's ledger, and before a payment is recorded. The amount box starts empty.
 * The fetch mock answers in the shapes partMonthRent.realdb.test.ts pins on the
 * real routes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";
import { DEPOSIT_RETURN_RULES } from "../../shared/regulatory/depositReturnRules";

const who = vi.hoisted(() => ({ role: "owner" }));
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
  useUserPermissions: () => ({ data: { role: who.role }, isError: false }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEASE = "aaaaaaaa-0000-4000-8000-000000000001";
const POST = `/api/leases/${LEASE}/part-month-rent`;
const part = { chargedForMonth: "2027-01-01", code: "partial_first_period", leaseDay: "2027-01-15", dueDate: "2027-01-15", maxCents: 100_000, isSection8: false };
const lease = {
  id: LEASE, propertyId: 42, unitLabel: null, startDate: "2027-01-15", endDate: null, monthlyRentCents: 100_000, currentRentCents: 100_000, rentDueDayOfMonth: 1,
  securityDepositCents: 0, isSection8: false, state: "TX", versionNumber: 1, pastEnd: null, soldProperty: null, status: "active", label: "12 Oak St, Austin",
};
const charge = (over: Record<string, unknown> = {}) => ({
  id: "c1", chargedForMonth: "2027-02-01", dueDate: "2027-02-01", amountCents: 100_000, lateFeeCents: 0, paidCents: 0, balanceCents: 100_000,
  legalPosture: "ok", voidedAt: null, voidReason: null, voidedAmountCents: null, voidedLateFeeCents: null, lateFeeWaivedCents: 0, lateFeeWaiveReason: null,
  payments: [], ...over,
});

type Reply = { status?: number; body: unknown };
let partMonths: { open: unknown[]; nowWholeChargeIds: string[] };
let charges: unknown[];
let skipped: unknown[];
let answer: Reply;
let sent: unknown[];

function reply(method: string, url: string): Reply {
  if (method === "POST" && url === POST) return answer;
  if (url === "/deposit-return-rules.json") return { body: DEPOSIT_RETURN_RULES };
  if (url === "/api/leases") return { body: { leases: [lease] } };
  if (url === "/api/rent-charges/scheduled-preview") {
    return {
      body: {
        throughDate: "2027-02-10", pastEnd: [], soldProperty: [],
        leases: [{ leaseId: LEASE, label: lease.label, unitLabel: null, create: [], skipped, totalToPostCents: 0 }],
      },
    };
  }
  if (url === "/api/late-fee-rules") return { body: { rules: [] } };
  if (url === "/api/rent/late-fee-proposals") return { body: { proposals: [] } };
  if (url.endsWith("/ledger")) {
    return { body: { lease, partMonths, charges, unappliedPayments: [], totals: { totalDueCents: 0, totalPaidCents: 0, totalBalanceCents: 0, totalLateFeesCents: 0 } } };
  }
  if (url === "/api/rent/aging") {
    return {
      body: {
        asOf: "2027-02-10", totalsByBucket: {},
        charges: [{
          id: "c1", lease_id: LEASE, lease_label: lease.label, charged_for_month: "2027-02-01", due_date: "2027-02-01",
          amount_cents: 100_000, balance_cents: 100_000, late_fee_cents: 0, legal_posture: "ok", days_overdue: 9,
        }],
      },
    };
  }
  return { body: {} };
}

let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const save = () => byId("button-part-month-save") as HTMLButtonElement;
const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: Element | null | undefined) {
  expect(el, "element to click").toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}
/** Type into a field, which must have a label. */
async function type(testId: string, value: string) {
  const el = byId(testId) as HTMLInputElement;
  expect(document.querySelector(`label[for="${el.id}"]`), `label for ${testId}`).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function mount() {
  const { default: Page } = await import("../../client/src/pages/rent-roll");
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(Page))); });
  await vi.waitFor(async () => { await flush(); expect(byId("button-open-ledger-c1")).not.toBeNull(); }, { timeout: 5_000 });
}
const openLedger = async () => {
  await mount();
  await click(byId("button-open-ledger-c1"));
};

const DEFAULTS = queryClient.getDefaultOptions().queries;
beforeAll(() => {
  queryClient.setDefaultOptions({ queries: { ...DEFAULTS, retry: false } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
});
afterAll(() => queryClient.setDefaultOptions({ queries: DEFAULTS }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-02-10T12:00:00Z") });
  who.role = "owner";
  partMonths = { open: [{ ...part, beforeTracking: false }], nowWholeChargeIds: [] };
  charges = [charge()];
  skipped = [{ chargedForMonth: "2027-01-01", code: "partial_first_period", reason: "…", part }];
  answer = { status: 200, body: { charge: {}, paidFromCreditCents: 0, heldCreditCents: 0 } };
  sent = [];
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && url === POST) sent.push(JSON.parse(String(init?.body)));
    const { status = 200, body } = reply(method, url);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.useRealTimers();
});

describe("posting a part month of rent", () => {
  it("from the ledger: the box starts empty, no amount is suggested, and what is typed is what is sent", async () => {
    await openLedger();
    expect(byId("ledger-part-month-2027-01")?.textContent).toContain("2027-01 is a part month: the lease starts 2027-01-15. No rent is charged for it");
    expect(byId("ledger-part-month-2027-01")?.textContent).not.toContain("before you added this lease");
    await click(byId("button-post-part-month-2027-01"));
    const box = byId("input-part-month-amount") as HTMLInputElement;
    expect([box.value, box.placeholder]).toEqual(["", ""]);
    expect(dialog()).not.toMatch(/\$\d/);
    expect(dialog()).toContain("It is due 2027-01-15");
    for (const bad of ["", "0", "5x8", "1000.01"]) {
      await type("input-part-month-amount", bad);
      expect(save().disabled, bad).toBe(true);
    }
    expect(byId("part-month-too-much")?.textContent).toContain("The most you can post for this month is $1,000.00");

    await type("input-part-month-amount", "548");
    answer = { status: 409, body: { error: "MONTH_ALREADY_CHARGED", message: "January 2027 is already charged on this lease, so nothing was added." } };
    await click(save());
    expect(byId("part-month-error")?.textContent).toContain("January 2027 is already charged");

    answer = { status: 200, body: { charge: {}, paidFromCreditCents: 54_800, heldCreditCents: 0 } };
    partMonths = { open: [], nowWholeChargeIds: [] };
    await click(save());
    expect(sent[1]).toEqual({ month: "2027-01-01", amountCents: 54_800 });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(byId("ledger-part-month-2027-01"), "the ledger was read again").toBeNull();
  });

  it("from Rent due", async () => {
    await mount();
    const row = byId(`rent-due-part-${LEASE}-2027-01`);
    expect(row?.textContent).toContain("2027-01 is a part month, so it is not posted by itself. Post the amount you and the tenant agreed.");
    await click(byId(`button-rent-due-part-${LEASE}-2027-01`));
    await type("input-part-month-amount", "548.00");
    await click(save());
    expect(sent).toEqual([{ month: "2027-01-01", amountCents: 54_800 }]);
  });

  it("is said before a payment is recorded, whether it would be held or go to another month", async () => {
    await openLedger();
    expect(byId("payment-part-month-2027-01"), "nothing typed yet").toBeNull();
    await type("input-payment-amount", "548");
    expect(byId("payment-part-month-2027-01")?.textContent).toContain("No rent is charged yet for 2027-01, a part month.");
    await click(byId("button-payment-part-month-2027-01"));
    await type("input-part-month-amount", "548");
    partMonths = { open: [], nowWholeChargeIds: [] };
    await click(save());
    expect(sent).toEqual([{ month: "2027-01-01", amountCents: 54_800 }]);
    expect(byId("payment-part-month-2027-01")).toBeNull();
    expect((byId("input-payment-amount") as HTMLInputElement).value, "the payment typed is kept").toBe("548");
  });

  it("one from before the lease was added is raised on a payment only when some of it would be left over", async () => {
    partMonths.open = [{ ...part, beforeTracking: true }];
    await openLedger();
    expect(byId("ledger-part-month-2027-01")?.textContent).toContain("from before you added this lease");
    await type("input-payment-amount", "1000");
    expect(byId("payment-part-month-2027-01")).toBeNull();
    await type("input-payment-amount", "1000.01");
    expect(byId("payment-part-month-2027-01")).not.toBeNull();
  });

  it("a housing authority's lease asks for both parts, and sends them with their total", async () => {
    partMonths.open = [{ ...part, isSection8: true, beforeTracking: false }];
    await openLedger();
    await click(byId("button-post-part-month-2027-01"));
    expect(byId("input-part-month-amount")).toBeNull();
    await type("input-part-month-authority", "400");
    expect(save().disabled, "the tenant's part is missing").toBe(true);
    await type("input-part-month-tenant", "148");
    expect(byId("part-month-total")?.textContent).toBe("Total for the month: $548.00");
    await click(save());
    expect(sent).toEqual([{ month: "2027-01-01", amountCents: 54_800, hapPortionCents: 40_000, tenantPortionCents: 14_800 }]);
  });

  it("a member is told who can, and is offered no button", async () => {
    who.role = "member";
    await openLedger();
    expect(byId("ledger-part-month-2027-01")?.textContent).toContain("An owner or admin can post the amount you agreed.");
    for (const id of ["button-post-part-month-2027-01", `button-rent-due-part-${LEASE}-2027-01`]) expect(byId(id), id).toBeNull();
  });

  it("a charge for a month the lease now covers whole says how to charge the rest", async () => {
    partMonths = { open: [], nowWholeChargeIds: ["c1"] };
    await openLedger();
    expect(byId("part-month-now-whole-c1")?.textContent).toContain("the lease now covers all of it");
  });
});
