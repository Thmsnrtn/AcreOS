// @vitest-environment jsdom
/**
 * The tenant ledger on the REAL Rent roll page: what each payment line says,
 * the Void action on money held as credit, and the amount a card link asks for
 * when a housing authority pays part of the rent. The fetch mock answers in
 * the shapes rentCheckoutLink.realdb.test.ts pins on the real routes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../../client/src/lib/queryClient";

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
  useUserPermissions: () => ({ data: { role: who.role } }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEASE = "aaaaaaaa-0000-4000-8000-000000000001";
const LINK = `POST /api/leases/${LEASE}/rent-checkout`;
type Row = Record<string, unknown>;
let answers: Record<string, { status?: number; body: unknown }>;
let calls: Array<{ key: string; body: unknown }>;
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
async function type(id: string, value: string) {
  const el = byId(id) as HTMLInputElement;
  expect(document.querySelector(`label[for="${el.id}"]`), `label for ${id}`).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const charge = (over: Row = {}): Row => ({
  id: "c1", chargedForMonth: "2026-11-01", dueDate: "2026-11-01", amountCents: 100_000, lateFeeCents: 0, paidCents: 0, balanceCents: 100_000, legalPosture: "ok", lateFeeWaivedCents: 0, payments: [], ...over,
});
const payment = (over: Row = {}): Row => ({
  id: "p1", amountCents: 100_000, receivedAt: "2026-11-03", payorType: "tenant", method: "check", notes: null, isPartial: false, appliedToThisChargeCents: 100_000, allocation: { id: "a1", releasedCents: 0 }, ...over,
});

async function openLedger(over: Row) {
  answers[`GET /api/leases/${LEASE}/ledger`] = {
    body: {
      lease: { id: LEASE, propertyId: 42, unitLabel: null, startDate: "2026-01-01", endDate: null, monthlyRentCents: 100_000, rentDueDayOfMonth: 1, securityDepositCents: 0, isSection8: false, state: "TX", versionNumber: 1, status: "active" },
      charges: [charge()], unappliedPayments: [], tenantShare: null,
      totals: { totalDueCents: 0, totalPaidCents: 0, totalBalanceCents: 0, totalLateFeesCents: 0 },
      ...over,
    },
  };
  const { default: RentRoll } = await import("../../client/src/pages/rent-roll");
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(RentRoll))));
  await vi.waitFor(async () => { await flush(); expect(byId("button-open-ledger-c1")).not.toBeNull(); }, { timeout: 5_000 });
  await click("button-open-ledger-c1");
}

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
  who.role = "owner";
  calls = [];
  answers = {
    "GET /api/leases": { body: { leases: [] } },
    "GET /api/late-fee-rules": { body: { rules: [] } },
    "GET /api/rent/late-fee-proposals": { body: { proposals: [] } },
    "GET /api/rent-charges/scheduled-preview": { body: { throughDate: "2026-12-21", leases: [], pastEnd: [], soldProperty: [] } },
    "GET /api/rent/aging": {
      body: { asOf: "2026-12-21", totalsByBucket: {}, charges: [{ id: "c1", lease_id: LEASE, lease_label: "12 Oak St", charged_for_month: "2026-11-01", due_date: "2026-11-01", amount_cents: 100_000, balance_cents: 100_000, late_fee_cents: 0, legal_posture: "late", days_overdue: 50 }] },
    },
  };
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const key = `${(init?.method ?? "GET").toUpperCase()} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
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

describe("a payment line", () => {
  it("shows the part on that month, and the whole payment when it covers more", async () => {
    const whole = { amountCents: 240_000 };
    await openLedger({
      charges: [
        charge({ balanceCents: 0, payments: [payment({ ...whole, appliedToThisChargeCents: 120_000 })] }),
        charge({ id: "c2", chargedForMonth: "2026-12-01", payments: [payment({ ...whole, appliedToThisChargeCents: 120_000, allocation: { id: "a2" } })] }),
      ],
    });
    const lines = [...document.querySelectorAll('[data-testid="payment-line-p1"]')].map((l) => l.textContent);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("$1,200.00 of a $2,400.00 payment applied to 2026-11");
    expect(lines[1]).toContain("$1,200.00 of a $2,400.00 payment applied to 2026-12");
    expect(document.querySelectorAll('[data-testid="button-void-payment-p1"]'), "one Void for one payment").toHaveLength(1);
  });

  it("shows a payment that is all on one month, or was recorded before payments could be split, as before", async () => {
    await openLedger({ charges: [charge({ payments: [payment(), payment({ id: "old", appliedToThisChargeCents: null, allocation: null })] })] });
    for (const id of ["p1", "old"]) {
      expect(byId(`payment-line-${id}`)?.textContent).toContain("$1,000.00 applied to 2026-11");
      expect(byId(`payment-line-${id}`)?.textContent).not.toContain("payment applied");
    }
  });
});

describe("money held as credit", () => {
  const credit = (over: Row = {}): Row => ({ id: "cr", amountCents: 25_000, unappliedCents: 25_000, receivedAt: "2026-11-09", payorType: "tenant", notes: null, stripePaymentIntentId: null, ...over });

  it("has the same Void action, through the same route", async () => {
    await openLedger({ unappliedPayments: [credit()] });
    await click("button-void-payment-cr");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Void the $250.00 payment of 2026-11-09?");
    await type("input-void-reason-cr", "typed for the wrong tenant");
    answers["POST /api/rent-payments/cr/void"] = { body: { note: "Voided." } };
    await click("button-confirm-void-cr");
    expect(calls.find((c) => c.key === "POST /api/rent-payments/cr/void")?.body).toEqual({ reason: "typed for the wrong tenant" });
  });

  it("offers one Void when part of the same payment is on a month, and says what the credit is part of", async () => {
    await openLedger({
      charges: [charge({ payments: [payment({ id: "cr", amountCents: 125_000 })] })],
      unappliedPayments: [credit({ amountCents: 125_000 })],
    });
    expect(byId("payment-unapplied-cr")?.textContent).toContain("$250.00 of a $1,250.00 payment received with no open charge");
    expect(document.querySelectorAll('[data-testid="button-void-payment-cr"]')).toHaveLength(1);
  });

  it("says a card payment is checked with Stripe first", async () => {
    await openLedger({ unappliedPayments: [credit({ stripePaymentIntentId: "pi_1" })] });
    await click("button-void-payment-cr");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("We ask Stripe first");
  });

  it("a member is offered no Void", async () => {
    who.role = "member";
    await openLedger({ unappliedPayments: [credit()] });
    expect(byId("payment-unapplied-cr")).not.toBeNull();
    expect(byId("button-void-payment-cr")).toBeNull();
  });
});

describe("the card link when a housing authority pays part of the rent", () => {
  const share = (tenantCents: number, housingAuthorityCents: number, unassignedCents = 0) => ({ tenantShare: { tenantCents, housingAuthorityCents, unassignedCents } });
  const amount = () => byId("input-rent-link-amount") as HTMLInputElement;

  it("starts at the tenant's share, says whose the rest is, and lets the server work the default out", async () => {
    await openLedger(share(30_000, 70_000));
    expect(amount().value).toBe("300.00");
    expect(byId("text-rent-link-share")?.textContent).toContain("$1,000.00 is owed. $700.00 of it is the housing authority's. $300.00 is the tenant's own share.");
    answers[LINK] = { body: { url: "https://checkout.example/1", amountCents: 30_000, reused: false } };
    await click("button-collect-rent");
    expect(calls.find((c) => c.key === LINK)?.body).toEqual({});
    expect(byId("text-rent-link")?.textContent).toContain("For $300.00");
  });

  it("sends an amount that was typed, and says when it is more than the share", async () => {
    await openLedger(share(30_000, 70_000));
    await type("input-rent-link-amount", "450.50");
    expect(byId("text-rent-link-over-share")?.textContent).toContain("$150.50 more than the tenant's recorded share");
    await click("button-collect-rent");
    expect(calls.find((c) => c.key === LINK)?.body).toEqual({ amountCents: 45_050 });
  });

  it("suggests nothing when the share is paid or not recorded, and says why the button is off", async () => {
    await openLedger(share(0, 100_000));
    expect(amount().value).toBe("");
    expect(byId("text-rent-link-share")?.textContent).toContain("All of it is the housing authority's");
    expect(byId("button-collect-rent")).toHaveProperty("disabled", true);
    expect(byId("text-rent-link-amount-needed")?.textContent).toBe("Enter an amount to make a link.");
    await type("input-rent-link-amount", "12.345");
    expect(byId("text-rent-link-amount-needed")?.textContent).toMatch(/dollars and cents/);
    await type("input-rent-link-amount", "50");
    expect(byId("button-collect-rent")).toHaveProperty("disabled", false);
  });

  it("claims nothing about the housing authority when no split is recorded", async () => {
    await openLedger(share(0, 0, 100_000));
    expect(byId("text-rent-link-share")?.textContent).toMatch(/^\$1,000\.00 is owed\. For \$1,000\.00, whose share it is isn't recorded\./);
    expect(amount().value).toBe("");
  });

  it("shows no amount box on a lease with no subsidy", async () => {
    await openLedger({});
    expect(amount()).toBeNull();
    await click("button-collect-rent");
    expect(calls.find((c) => c.key === LINK)?.body).toEqual({});
  });
});
