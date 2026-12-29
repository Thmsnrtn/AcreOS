// @vitest-environment jsdom
/**
 * Correcting a rental's ledger, on the REAL Rent roll and Leases pages: void a
 * charge, waive its late fee, add a missing deposit, clear a deposit record,
 * and the notice on a lease whose property is marked sold. The fetch mock
 * answers in the shapes rentCorrections.realdb.test.ts pins on the real routes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";
import { DEPOSIT_RETURN_RULES } from "../../shared/regulatory/depositReturnRules";

const who = vi.hoisted(() => ({ role: "owner" as string | undefined, unreadable: false }));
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
  useUserPermissions: () => ({ data: who.role ? { role: who.role } : undefined, isError: who.unreadable }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RUN = "aaaaaaaa-0000-4000-8000-000000000001";
const LEFT = "bbbbbbbb-0000-4000-8000-000000000002";
const NONE = "cccccccc-0000-4000-8000-000000000003";
const RUN_NAME = "12 Oak St, Austin · whole property · Sam Ortiz";
const none = { returned: null, statement: null, kept: [] };
const base = {
  propertyId: 42, unitLabel: null, startDate: "2026-01-01", endDate: null, monthlyRentCents: 140_000, rentDueDayOfMonth: 1,
  securityDepositCents: 0, isSection8: false, state: "TX", versionNumber: 1, pastEnd: null, soldProperty: null,
};
const charge = (over: Record<string, unknown>) => ({
  id: "c1", chargedForMonth: "2026-11-01", dueDate: "2026-11-01", amountCents: 140_000, lateFeeCents: 0, paidCents: 0, balanceCents: 140_000,
  legalPosture: "late", voidedAt: null, voidReason: null, voidedAmountCents: null, voidedLateFeeCents: null, lateFeeWaivedCents: 0, lateFeeWaiveReason: null,
  payments: [], ...over,
});

type Reply = { status?: number; body: unknown };
let leases: Array<Record<string, unknown>>;
let charges: Array<Record<string, unknown>>;
let sold: unknown[];
let answers: Record<string, Reply>;
let calls: Array<{ method: string; url: string; body: unknown }>;

function reply(method: string, url: string): Reply {
  const written = answers[`${method} ${url}`];
  if (written) return written;
  if (url === "/deposit-return-rules.json") return { body: DEPOSIT_RETURN_RULES };
  if (url === "/api/leases") return { body: { leases } };
  if (url === "/api/rent-charges/scheduled-preview") return { body: { throughDate: "2026-12-21", leases: [], pastEnd: [], soldProperty: sold } };
  if (url === "/api/late-fee-rules") return { body: { rules: [] } };
  if (url === "/api/rent/late-fee-proposals") return { body: { proposals: [] } };
  if (url.endsWith("/ledger")) {
    return { body: { lease: leases[0], charges, unappliedPayments: [], totals: { totalDueCents: 0, totalPaidCents: 0, totalBalanceCents: 0, totalLateFeesCents: 0 } } };
  }
  if (url === "/api/rent/aging") {
    return {
      body: {
        asOf: "2026-12-21", totalsByBucket: {},
        charges: [{
          id: "c1", lease_id: RUN, lease_label: RUN_NAME, charged_for_month: "2026-11-01", due_date: "2026-11-01",
          amount_cents: 140_000, balance_cents: 140_000, late_fee_cents: 0, legal_posture: "late", days_overdue: 50,
        }],
      },
    };
  }
  return { body: {} };
}

let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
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
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url).map((c) => c.body);
const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? "";

async function mount(page: "rent-roll" | "leases" = "rent-roll") {
  const { default: Page } = page === "leases"
    ? await import("../../client/src/pages/leases")
    : await import("../../client/src/pages/rent-roll");
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(Page))); });
  await vi.waitFor(async () => { await flush(); expect(byId(page === "leases" ? `end-lease-${RUN}` : "button-open-ledger-c1")).not.toBeNull(); }, { timeout: 5_000 });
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
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-21T12:00:00Z") });
  who.role = "owner";
  who.unreadable = false;
  leases = [
    { ...base, id: RUN, status: "active", label: RUN_NAME, deposit: { totalCents: 0, record: none, securityMissing: true, fromInspection: false } },
    { ...base, id: LEFT, status: "ended", endDate: "2026-10-31", label: "9 Elm Ave", deposit: { totalCents: 150_000, record: none, securityMissing: false, fromInspection: false } },
    { ...base, id: NONE, status: "ended", endDate: "2026-10-31", label: "4 Fir Ct", deposit: { totalCents: 0, record: none, securityMissing: true, fromInspection: false } },
  ];
  charges = [charge({})];
  sold = [];
  answers = {};
  calls = [];
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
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

describe("a rent charge on the ledger", () => {
  it("can be voided with a reason, and then shows what it was and why", async () => {
    charges = [charge({ paidCents: 40_000, balanceCents: 100_000 })];
    await openLedger();
    const button = byId("button-void-charge-c1");
    expect(button?.getAttribute("aria-label")).toBe("Void the 2026-11 charge");
    expect(byId("button-waive-fee-c1"), "no late fee to waive").toBeNull();
    await click(button);
    expect(dialog()).toContain("Rent for 2026-11 can't be posted on this lease again");
    expect(byId("correction-paid")?.textContent).toContain("$400.00 has been paid on it");
    const confirm = () => byId("button-correction-confirm") as HTMLButtonElement;
    expect(confirm().disabled, "a reason first").toBe(true);

    await type("input-correction-reason", " moved out in October ");
    answers["POST /api/rent-charges/c1/void"] = { status: 409, body: { error: "PAID_AMOUNT_UNEXPLAINED", message: "Nothing was changed." } };
    await click(confirm());
    expect(byId("correction-error")?.textContent).toContain("Nothing was changed.");

    answers["POST /api/rent-charges/c1/void"] = { body: { removedCents: 140_000, freedCents: 40_000, appliedToOtherChargesCents: 0, heldCreditCents: 40_000 } };
    charges = [charge({
      amountCents: 0, balanceCents: 0, legalPosture: "ok", voidedAt: "2026-12-21T12:00:00Z", voidReason: "moved out in October", voidedAmountCents: 140_000, voidedLateFeeCents: 5_000,
      payments: [{ id: "p1", amountCents: 40_000, receivedAt: "2026-11-03", payorType: "tenant", method: "check", notes: null, isPartial: true, appliedToThisChargeCents: 0, allocation: { releasedCents: 40_000 } }],
    })];
    await click(confirm());
    expect(sent("POST", "/api/rent-charges/c1/void")[1]).toEqual({ reason: "moved out in October" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const rowText = byId("ledger-charge-c1")!.textContent!;
    expect(rowText).toContain("Voided");
    expect(rowText).toContain("Was $1,400.00 plus a $50.00 late fee. Reason: moved out in October");
    expect(byId("button-void-charge-c1")).toBeNull();
    expect(byId("ledger-charge-c1")!.querySelector('select,[role="combobox"]'), "no posture on it").toBeNull();
    expect(document.body.textContent).toContain("$400.00 of it freed when this charge was voided");
  });

  it("a late fee can be waived on its own, and the row says so", async () => {
    charges = [charge({ lateFeeCents: 5_000, balanceCents: 145_000 })];
    await openLedger();
    await click(byId("button-waive-fee-c1"));
    expect(dialog()).toContain("Waive the $50.00 late fee for 2026-11?");
    expect(dialog()).toContain("the same fee is not suggested again");
    expect(byId("correction-paid")).toBeNull();
    await type("input-correction-reason", "bank holiday");
    answers["POST /api/rent-charges/c1/waive-late-fee"] = { body: { removedCents: 5_000, freedCents: 0, appliedToOtherChargesCents: 0, heldCreditCents: 0 } };
    charges = [charge({ lateFeeWaivedCents: 5_000, lateFeeWaiveReason: "bank holiday" })];
    await click(byId("button-correction-confirm"));
    expect(sent("POST", "/api/rent-charges/c1/waive-late-fee")).toEqual([{ reason: "bank holiday" }]);
    expect(byId("charge-fee-waived-c1")?.textContent).toBe("$50.00 late fee waived. Reason: bank holiday");
    expect(byId("button-void-charge-c1"), "the rent can still be voided").not.toBeNull();
  });

  it("a member is offered none of it; an unreadable role is", async () => {
    who.role = "member";
    await openLedger();
    expect(byId("ledger-charge-c1")).not.toBeNull();
    for (const id of ["button-void-charge-c1", "ledger-no-deposit", "list-deposit-missing"]) expect(byId(id), id).toBeNull();
    await act(async () => { root.unmount(); });
    root = createRoot(container);
    who.role = undefined;
    who.unreadable = true;
    await openLedger();
    expect(byId("button-void-charge-c1")).not.toBeNull();
  });

  it("where freed money went is said plainly", async () => {
    const { freedMoneyText } = await import("../../client/src/components/rentals/charge-corrections");
    expect(freedMoneyText({ removedCents: 1, freedCents: 0, appliedToOtherChargesCents: 0, heldCreditCents: 9 })).toBe("Nothing had been paid on it.");
    expect(freedMoneyText({ removedCents: 1, freedCents: 100_000, appliedToOtherChargesCents: 60_000, heldCreditCents: 40_000 })).toBe(
      "$1,000.00 the tenant had paid on it was freed. $600.00 went to other open charges on this lease. $400.00 is held as credit for the next charge.",
    );
  });
});

describe("a card payment on the ledger", () => {
  const paid = (over: Record<string, unknown>) => ({
    id: "p1", amountCents: 140_000, receivedAt: "2026-11-03", payorType: "tenant", method: "stripe", notes: null, isPartial: false,
    stripePaymentIntentId: "pi_1", appliedToThisChargeCents: 140_000, allocation: { releasedCents: 0 }, ...over,
  });

  it("can be voided: the dialog says Stripe is asked first, and a refusal is shown", async () => {
    charges = [charge({ balanceCents: 0, paidCents: 140_000, payments: [paid({})] })];
    await openLedger();
    await click(byId("button-void-payment-p1"));
    expect(dialog()).toContain("We ask Stripe first and take off only what went back to the tenant");
    await type("input-void-reason-p1", "lost the dispute");
    answers["POST /api/rent-payments/p1/void"] = { status: 409, body: { error: "COLLECTED_ONLINE", message: "Refund it in your Stripe account." } };
    await click(byId("button-confirm-void-p1"));
    expect(sent("POST", "/api/rent-payments/p1/void")).toEqual([{ reason: "lost the dispute" }]);
    expect(dialog(), "still open after a refusal").toContain("We ask Stripe first");
  });

  it("a payment typed by hand keeps its own words", async () => {
    charges = [charge({ balanceCents: 0, paidCents: 140_000, payments: [paid({ stripePaymentIntentId: null, method: "check" })] })];
    await openLedger();
    await click(byId("button-void-payment-p1"));
    expect(dialog()).toContain("Use this for a payment recorded by mistake");
    expect(dialog()).not.toContain("Stripe");
  });

  it("money that went back is not called a void", async () => {
    charges = [charge({
      payments: [
        paid({ voided: true, moneyWentBack: true }),
        paid({ id: "p2", amountCents: -140_000, receivedAt: "2026-12-10", isVoidReversal: true, moneyWentBack: true, notes: "went back to the tenant" }),
        paid({ id: "p3", amountCents: 1_000, voided: true, stripePaymentIntentId: null }),
      ],
    })];
    await openLedger();
    expect(byId("badge-payment-voided-p1")?.textContent).toBe("Money returned");
    expect(byId("badge-payment-voided-p3")?.textContent).toBe("Voided");
    expect(byId("payment-line-p2")?.textContent).toContain("went back, taken off 2026-11");
    expect(byId("button-void-payment-p1")).toBeNull();
  });
});

describe("a deposit left off the lease", () => {
  it("is added from the ended lease's line on the deposit card", async () => {
    await mount();
    await vi.waitFor(async () => { await flush(); expect(byId("list-deposit-missing")).not.toBeNull(); });
    expect(byId("list-deposit-missing")!.textContent).toContain("4 Fir Ct, ended 2026-10-31");
    await click(byId(`button-add-deposit-${NONE}`));
    expect(dialog()).toContain("the deadline to return it shows once you save");
    const save = () => byId("button-add-deposit-save") as HTMLButtonElement;
    await type("input-add-deposit", "1,5x0");
    expect(save().disabled).toBe(true);
    expect(dialog()).toContain("Enter the amount like 1,500.00.");
    await type("input-add-deposit", "0");
    expect(save().disabled, "$0 is no deposit").toBe(true);
    await type("input-add-deposit", "1,500.50");
    answers[`POST /api/leases/${NONE}/security-deposit`] = { body: { deposit: {} } };
    leases = leases.map((l) => (l.id === NONE ? { ...l, deposit: { totalCents: 150_050, record: none, securityMissing: false } } : l));
    await click(save());
    expect(sent("POST", `/api/leases/${NONE}/security-deposit`)).toEqual([{ amountCents: 150_050 }]);
    expect(byId(`deposit-clock-${NONE}`)?.textContent).toContain("4 Fir Ct");
    expect(byId("list-deposit-missing")).toBeNull();
  });

  it("is added to a running lease from its ledger, and a refusal is shown", async () => {
    await openLedger();
    await click(byId("ledger-no-deposit")!.querySelector("button"));
    expect(dialog()).toContain("The deadline to return it starts when the lease ends.");
    await type("input-add-deposit", "900");
    answers[`POST /api/leases/${RUN}/security-deposit`] = { status: 409, body: { message: "A security deposit is already recorded on this lease, so nothing was changed." } };
    await click(byId("button-add-deposit-save"));
    expect(byId("add-deposit-error")?.textContent).toContain("already recorded");
  });
});

it.each([
  [true, "The amounts kept stay, because they came from the move-out inspection."],
  [false, "This clears the dates and amounts, and the deadline shows again."],
])("'Clear it' says what it clears (from an inspection: %s)", async (fromInspection, words) => {
  const record = { returned: { on: "2026-11-15", amountCents: 100_000 }, statement: null, kept: [{ description: "Blind", amountCents: 20_000 }] };
  leases = leases.map((l) => (l.id === LEFT ? { ...l, deposit: { totalCents: 150_000, record, fromInspection } } : l));
  await mount();
  await vi.waitFor(async () => { await flush(); expect(byId(`button-deposit-return-${LEFT}`)).not.toBeNull(); });
  await click(byId(`button-deposit-return-${LEFT}`));
  await click(byId("button-deposit-remove"));
  expect(dialog()).toContain(words);
});

describe("a lease on a property marked sold", () => {
  const FACT = "This property is marked sold (2026-12-01), and this lease is still active, so its rent keeps being posted here.";
  beforeEach(() => {
    leases[0] = { ...leases[0], soldProperty: { soldOn: "2026-12-01", endDate: null } };
    sold = [{ leaseId: RUN, label: RUN_NAME, soldOn: "2026-12-01", endDate: null }];
  });

  it("Rent due and its ledger say so, with End lease", async () => {
    await openLedger();
    expect(byId("rent-due-empty")).toBeNull();
    expect(byId(`rent-due-sold-${RUN}`)?.textContent).toContain(RUN_NAME);
    for (const id of [`rent-due-sold-${RUN}`, `ledger-sold-${RUN}`]) expect(byId(id)?.textContent).toContain(FACT);
    await click(byId(`rent-due-sold-${RUN}`)!.querySelector(`button[aria-label="End lease: ${RUN_NAME}"]`));
    expect(document.getElementById("end-lease-date")).not.toBeNull();
  });

  it("the Leases page says so on the row, and only there", async () => {
    await mount("leases");
    expect(byId(`lease-sold-${RUN}`)?.textContent).toContain(FACT);
    expect(byId(`end-lease-${RUN}`)).not.toBeNull();
    expect(byId(`lease-sold-${LEFT}`)).toBeNull();
  });
});
