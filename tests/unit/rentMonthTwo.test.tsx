// @vitest-environment jsdom
/**
 * The rent roll and leases pages in a rental's second month (hunt 2026-12-21,
 * R1-R3), on the REAL pages:
 *   1. an active lease past its end date said nothing: "No rent to post", no
 *      balance, no choice offered;
 *   2. leases were named by eight characters of a database id;
 *   3. a returned deposit kept counting "days OVERDUE", and a $0 deposit had a
 *      deadline.
 * The fetch mock answers in the shapes rentMonthTwo.realdb.test.ts pins on the
 * real routes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";
import { DEPOSIT_RETURN_RULES } from "../../shared/regulatory/depositReturnRules";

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
  useUserPermissions: () => ({ data: { role: "owner" }, isError: false }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAST = "aaaaaaaa-0000-4000-8000-000000000001";
const LEFT = "bbbbbbbb-0000-4000-8000-000000000002";
const ZERO = "cccccccc-0000-4000-8000-000000000003";
const PAST_NAME = "12 Oak St, Austin · unit 3B · Sam Ortiz and Lee Chan";
const LEFT_NAME = "9 Elm Ave, Austin · whole property · Dana Reyes";
const none = { returned: null, statement: null, kept: [] };
const base = {
  propertyId: 42, unitLabel: "3B", startDate: "2025-11-01", monthlyRentCents: 140_000, currentRentCents: 140_000, rentDueDayOfMonth: 1,
  securityDepositCents: 150_000, isSection8: false, state: "TX", versionNumber: 1, pastEnd: null,
};
const pastEnd = { endDate: "2026-10-31", rentPostedThrough: "2026-10-01" };

type Reply = { status?: number; body: unknown };
let leases: Array<Record<string, unknown>>;
let duePastEnd: unknown[];
let leasesFail: boolean;
let answers: Record<string, Reply>;
let calls: Array<{ method: string; url: string; body: unknown }>;

function reply(method: string, url: string): Reply {
  const written = answers[`${method} ${url}`];
  if (written) return written;
  if (url === "/deposit-return-rules.json") return { body: DEPOSIT_RETURN_RULES };
  if (url === "/api/leases") return leasesFail ? { status: 500, body: {} } : { body: { leases } };
  if (url === "/api/rent-charges/scheduled-preview") return { body: { throughDate: "2026-12-21", leases: [], pastEnd: duePastEnd } };
  if (url === "/api/late-fee-rules") return { body: { rules: [] } };
  if (url === "/api/rent/late-fee-proposals") return { body: { proposals: [] } };
  if (url.endsWith("/ledger")) {
    return { body: { lease: leases[0], charges: [], unappliedPayments: [], totals: { totalDueCents: 0, totalPaidCents: 0, totalBalanceCents: 0, totalLateFeesCents: 0 } } };
  }
  if (url === "/api/rent/aging") {
    return {
      body: {
        asOf: "2026-12-21",
        totalsByBucket: {},
        charges: [{
          id: "c1", lease_id: PAST, lease_label: PAST_NAME, charged_for_month: "2026-10-01", due_date: "2026-10-01",
          amount_cents: 140_000, balance_cents: 140_000, late_fee_cents: 0, legal_posture: "late", days_overdue: 81,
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
const button = (scope: Element | null, label: string) =>
  [...(scope?.querySelectorAll("button") ?? [])].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").startsWith(label));
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(document.querySelector(`label[for="${id}"]`), `label for ${id}`).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
const sent = (method: string, suffix: string) => calls.filter((c) => c.method === method && c.url.endsWith(suffix)).map((c) => c.body);

async function mount(page: "rent-roll" | "leases") {
  const { default: Page } = page === "leases"
    ? await import("../../client/src/pages/leases")
    : await import("../../client/src/pages/rent-roll");
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(Page))); });
  await flush();
  if (page === "rent-roll" && !leasesFail) {
    await vi.waitFor(async () => { await flush(); expect(byId(`deposit-clock-${LEFT}`)).not.toBeNull(); }, { timeout: 5_000 });
  }
}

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
  leases = [
    { ...base, id: PAST, status: "active", endDate: "2026-10-31", label: PAST_NAME, pastEnd, deposit: { totalCents: 150_000, record: none } },
    { ...base, id: LEFT, status: "ended", endDate: "2026-10-31", label: LEFT_NAME, unitLabel: null, deposit: { totalCents: 150_000, record: none } },
    { ...base, id: ZERO, status: "ended", endDate: "2026-10-31", label: "4 Fir Ct", securityDepositCents: 0, deposit: { totalCents: 0, record: none } },
  ];
  duePastEnd = [{ leaseId: PAST, label: PAST_NAME, ...pastEnd }];
  leasesFail = false;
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

const FACT = "This lease ended 2026-10-31 and is still marked active. No rent has been posted for any month after that.";

describe("an active lease past its end date", () => {
  it("Rent due names it, says rent stopped, and a month-to-month renewal is one tick away", async () => {
    await mount("rent-roll");
    expect(byId("rent-due-empty"), "not 'No rent to post'").toBeNull();
    const notice = byId(`rent-due-past-end-${PAST}`);
    expect(notice?.textContent).toContain(PAST_NAME);
    expect(notice?.textContent).toContain(FACT);

    await click(button(notice, "Renew"));
    expect((document.getElementById("renew-lease-start") as HTMLInputElement).value).toBe("2026-11-01");
    expect((byId("button-renew-lease-submit") as HTMLButtonElement).disabled, "no term is assumed").toBe(true);
    expect(document.querySelector('label[for="renew-lease-month-to-month"]')?.textContent).toBe("Month to month (no end date)");
    await click(document.getElementById("renew-lease-month-to-month"));

    answers[`POST /api/leases/${PAST}/renew`] = {
      status: 201,
      body: {
        lease: { startDate: "2026-11-01", endDate: null, monthlyRentCents: 140_000 }, currentLeaseEndDate: "2026-10-31",
        heldCreditCents: 0, voucherSplitCleared: false, rentStepsNotCarried: 0, unpostedChangeoverMonth: null, earlierStartNotice: null,
      },
    };
    duePastEnd = [];
    leases = leases.slice(1);
    await click(byId("button-renew-lease-submit"));
    expect(sent("POST", "/renew")).toEqual([{ newStartDate: "2026-11-01", newEndDate: null }]);
    // The lease has left the list; what happened must still be on screen.
    expect(byId(`rent-due-past-end-${PAST}`)).toBeNull();
    const text = document.querySelector('[role="dialog"]')!.textContent!;
    expect(text).toContain("month to month from 2026-11-01");
    expect(text).toContain("The old lease ended 2026-10-31.");
    expect(text).not.toContain("keeps charging");
    expect(text).toContain("full months that have begun since 2026-11-01");
  });

  it("the ledger says so for the chosen lease, and ending it later warns about the unposted time", async () => {
    await mount("rent-roll");
    await click(byId("button-open-ledger-c1"));
    const notice = byId(`ledger-past-end-${PAST}`);
    expect(notice?.textContent).toContain(FACT);
    await click(button(notice, "End lease"));
    await type("end-lease-date", "2026-10-31");
    expect(byId("end-lease-unposted")).toBeNull();
    await type("end-lease-date", "2026-12-15");
    expect(byId("end-lease-unposted")?.textContent).toContain("posts no rent for the time from then to 2026-12-15");
  });

  it("the leases page says it on the row, beside Renew and End lease", async () => {
    await mount("leases");
    expect(byId(`lease-past-end-${PAST}`)?.textContent).toContain(FACT);
    expect(byId(`renew-lease-${PAST}`)).not.toBeNull();
    expect(byId(`end-lease-${PAST}`)).not.toBeNull();
    expect(byId(`lease-past-end-${LEFT}`)).toBeNull();
  });
});

describe("naming a lease", () => {
  it("no list on the rent roll shows an id in place of a name", async () => {
    duePastEnd = [];
    await mount("rent-roll");
    await click(byId("button-open-ledger-c1"));
    expect(byId("card-rent-charge-c1")?.textContent).toContain(PAST_NAME);
    expect(byId("select-ledger-lease")?.textContent).toContain(`${PAST_NAME} · $1,400.00/mo · active · from 2025-11-01`);
    expect(byId(`deposit-clock-${LEFT}`)?.textContent).toContain(LEFT_NAME);
    const page = document.body.textContent!;
    for (const id of [PAST, LEFT, ZERO]) expect(page).not.toContain(id.slice(0, 8));
  });

  it("a list of leases that could not be read is an error, not 'no ended leases'", async () => {
    leasesFail = true;
    await mount("rent-roll");
    const page = document.body.textContent!;
    expect(page).toContain("Couldn't load your ended leases");
    expect(page).not.toContain("No ended or terminated leases");
  });
});

describe("the deposit clock", () => {
  it("records a return with what was kept, then stops counting", async () => {
    await mount("rent-roll");
    expect(byId(`deposit-clock-${LEFT}`)?.textContent).toContain("days OVERDUE");
    await click(byId(`button-deposit-return-${LEFT}`));
    await click(byId("button-deposit-return-save"));
    expect(byId("deposit-return-error")?.textContent).toContain("Add the day you returned money");
    await type("deposit-returned-on", "2026-11-15");
    await type("deposit-returned-amount", "1,2x0");
    await click(byId("button-deposit-return-save"));
    expect(byId("deposit-return-error")?.textContent).toContain("Enter the amount returned");
    await type("deposit-returned-amount", "1,200.50");
    await type("deposit-kept-what-0", "Carpet cleaning");
    await type("deposit-kept-amount-0", "199.50");
    expect(sent("PUT", "/return")).toEqual([]);

    const record = { returned: { on: "2026-11-15", amountCents: 120_050 }, statement: null, kept: [{ description: "Carpet cleaning", amountCents: 19_950 }] };
    leases = leases.map((l) => (l.id === LEFT ? { ...l, deposit: { totalCents: 150_000, record } } : l));
    await click(byId("button-deposit-return-save"));
    expect(sent("PUT", `/api/leases/${LEFT}/security-deposit/return`)).toEqual([record]);

    const row = byId(`deposit-clock-${LEFT}`)!.textContent!;
    expect(byId(`deposit-answered-${LEFT}`)?.textContent).toBe("Returned 2026-11-15");
    expect(row).not.toContain("OVERDUE");
    expect(row).toContain("$1,200.50 returned to the tenant on 2026-11-15");
    expect(row).toContain("$199.50 kept: Carpet cleaning");
    expect(row).toContain("$100.00 of the deposit is not recorded as returned or kept");
  });

  // 2026-12-28: this page counted from the lease's end date alone, so an
  // earlier walk-through left it showing a later deadline than the stored one.
  it("counts from the date the server names, and says which record it came from", async () => {
    await mount("rent-roll");
    expect(byId(`deposit-deadline-${LEFT}`)?.textContent).toBe("2026-11-30");
    expect(byId(`deposit-clock-${LEFT}`)?.textContent).toContain("Move-out is the lease's recorded end date.");
    leases = leases.map((l) => (l.id === LEFT ? { ...l, moveOut: { moveOutDate: "2026-10-20", basis: "move_out_inspection" } } : l));
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/leases"] }); });
    await flush();
    expect(byId(`deposit-deadline-${LEFT}`)?.textContent).toBe("2026-11-19");
    expect(byId(`deposit-clock-${LEFT}`)?.textContent).toContain("Move-out is the day of your move-out inspection.");
  });

  it("every lease that has started offers its inspections, and a draft does not", async () => {
    leases = [...leases, { ...leases[0], id: "draft-1", status: "draft", pastEnd: null }];
    await mount("leases");
    for (const id of [PAST, LEFT, ZERO]) expect(byId(`inspections-${id}`), id).not.toBeNull();
    expect(byId("inspections-draft-1")).toBeNull();
  });

  it("a record can be corrected or cleared, and a refusal is shown in the form", async () => {
    const record = { returned: null, statement: { on: "2026-11-20", method: "mail" }, kept: [] };
    leases = leases.map((l) => (l.id === LEFT ? { ...l, deposit: { totalCents: 150_000, record } } : l));
    await mount("rent-roll");
    expect(byId(`deposit-answered-${LEFT}`)?.textContent).toBe("Statement delivered 2026-11-20");
    await click(byId(`button-deposit-return-${LEFT}`));
    answers[`PUT /api/leases/${LEFT}/security-deposit/return`] = { status: 422, body: { message: "The statement date 2026-10-01 is before the tenant moved out (2026-10-31). Check the date." } };
    await type("deposit-statement-on", "2026-10-01");
    await click(byId("button-deposit-return-save"));
    expect(byId("deposit-return-error")?.textContent).toContain("before the tenant moved out (2026-10-31)");
    answers = {};
    await click(byId("button-deposit-remove"));
    await click(byId("button-deposit-remove-confirm"));
    expect(sent("PUT", "/return")[1]).toEqual({ returned: null, statement: null, kept: [] });
  });

  it("a $0 deposit has no clock, and the page says why", async () => {
    await mount("rent-roll");
    expect(byId(`deposit-clock-${ZERO}`)).toBeNull();
    expect(byId("deposit-clock-none-recorded")?.textContent).toContain("1 ended lease has no deposit recorded");
  });
});
