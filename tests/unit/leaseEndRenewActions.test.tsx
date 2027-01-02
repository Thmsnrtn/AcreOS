// @vitest-environment jsdom
/**
 * End lease and Renew on the REAL /leases page (hunt 2026-12-21, rental
 * finding 1). An active lease's action cell was a dash: no screen could end or
 * renew one. Mounted against a fetch mock that answers in the shape
 * tests/unit/leaseEndAndRenew.realdb.test.ts pins on the real routes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "../../client/src/lib/queryClient";

vi.mock("wouter", () => ({
  useSearch: () => "",
  Link: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: any) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useOrganization: () => ({ data: { onboardingData: { businessType: "buy_and_hold" } } }),
}));
for (const [file, name] of [["units-panel", "UnitsPanel"], ["expenses-panel", "ExpensesPanel"], ["t12-workspace", "T12Workspace"], ["bookings-panel", "BookingsPanel"], ["commercial-panel", "CommercialPanel"]]) {
  vi.doMock(`../../client/src/components/rentals/${file}`, () => ({ [name]: () => null }));
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEASE = {
  id: "lease-1", propertyId: 42, unitLabel: "3B", status: "active", startDate: "2026-01-01", endDate: "2026-11-30",
  monthlyRentCents: 140_000, currentRentCents: 140_000, isSection8: false, state: "TX", versionNumber: 1,
};
let lease: typeof LEASE;
let calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
let endAnswer: { status: number; body: unknown };
let renewAnswer: { status: number; body: unknown };

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
    let answer: { status: number; body: unknown } = { status: 200, body: {} };
    if (url === "/api/leases") answer = { status: 200, body: { leases: [lease] } };
    else if (url.endsWith("/end")) {
      answer = endAnswer;
      if (answer.status === 200) lease = { ...lease, status: "ended" };
    } else if (url.endsWith("/renew")) {
      answer = renewAnswer;
      if (answer.status === 201) lease = { ...lease, status: "renewed" };
    }
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "Content-Type": "application/json" } });
  }));
}

let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(el: HTMLElement | null) {
  expect(el, "element to click").not.toBeNull();
  await act(async () => { el!.click(); });
  await flush();
}
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(document.querySelector(`label[for="${id}"]`), `label for ${id}`).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}
const posted = (suffix: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix)).map((c) => c.body);

const DEFAULTS = queryClient.getDefaultOptions().queries;
beforeAll(() => queryClient.setDefaultOptions({ queries: { ...DEFAULTS, retry: false } }));
afterAll(() => queryClient.setDefaultOptions({ queries: DEFAULTS }));
beforeEach(async () => {
  // 2026-12-21: the date is pinned. These renewals happen before the lease ends
  // (2026-11-30); once it has ended the dialog says so instead (rentMonthTwo.test.tsx).
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-10T12:00:00Z") });
  lease = { ...LEASE };
  calls = [];
  queryClient.clear();
  installFetch();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const { default: LeasesPage } = await import("../../client/src/pages/leases");
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(LeasesPage)));
  });
  await flush();
}, 60_000);
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ending a lease from its row", () => {
  it("sends the move-out date and how it ended, then shows the deposit deadline and the rent posted past the end", async () => {
    endAnswer = {
      status: 200,
      body: {
        lease: { status: "terminated", endDate: "2026-10-15" },
        chargesAfterEnd: [{ id: "c1", chargedForMonth: "2026-11-01", chargeType: "base_rent", amountCents: 140_000, paidCents: 40_000, balanceCents: 100_000 }],
        fullChargeForPartialMonth: { id: "c0", chargedForMonth: "2026-10-01", chargeType: "base_rent", amountCents: 140_000, paidCents: 0, balanceCents: 140_000 },
        deposit: { tracked: true, recordedCents: 150_000, petDepositCents: 0, moveOutDate: "2026-10-15", deadlineDate: "2026-11-14", citation: "Tex. Prop. Code §92.103", unknownReason: null },
      },
    };
    await click(byId("end-lease-lease-1"));
    expect((byId("button-end-lease-submit") as HTMLButtonElement).disabled, "no date is assumed").toBe(true);
    await type("end-lease-date", "2026-10-15");
    await type("end-lease-outcome", "terminated");
    await click(byId("button-end-lease-submit"));
    expect(posted("/api/leases/lease-1/end")).toEqual([{ endDate: "2026-10-15", outcome: "terminated" }]);

    // The row has already changed to "ended"; the result must still be there.
    expect(byId("end-lease-lease-1")).toBeNull();
    const text = byId("end-lease-result")!.textContent!;
    expect(text).toContain("$1,500.00 is recorded");
    expect(text).toContain("2026-11-14");
    expect(text).toContain("RangeMeridian has not sent anything to the tenant");
    expect(text).toContain("2026-11: $1,400.00, $400.00 paid, $1,000.00 still shown as owed");
    expect(text).toContain("A full month was posted for 2026-10");
  });

  it("a state with no encoded deadline shows the reason and no date; a refusal is shown in the dialog", async () => {
    endAnswer = { status: 422, body: { error: "UNPROCESSABLE", message: "2030-01-01 has not come yet.", statusCode: 422 } };
    await click(byId("end-lease-lease-1"));
    await type("end-lease-date", "2026-10-31");
    await click(byId("button-end-lease-submit"));
    expect(byId("lease-action-error")!.textContent).toBe("2030-01-01 has not come yet.");

    endAnswer = {
      status: 200,
      body: {
        lease: { status: "ended", endDate: "2026-10-31" }, chargesAfterEnd: [], fullChargeForPartialMonth: null, unchargedPartMonth: "2026-10-01",
        deposit: { tracked: false, recordedCents: 0, petDepositCents: 0, moveOutDate: "2026-10-31", deadlineDate: null, citation: null, unknownReason: "No rule is encoded for this state." },
      },
    };
    await click(byId("button-end-lease-submit"));
    const text = byId("end-lease-result")!.textContent!;
    expect(text).toContain("No security deposit is recorded");
    expect(text).toContain("No rule is encoded for this state.");
    expect(byId("end-lease-charges")).toBeNull();
    expect(byId("end-lease-part-month")!.textContent).toContain("No rent is posted for 2026-10, the month the tenant left.");
  });
});

describe("renewing a lease from its row", () => {
  it("starts the day after the current lease ends, sends the agreed terms, and says what still needs a person", async () => {
    renewAnswer = {
      status: 201,
      body: {
        lease: { startDate: "2026-12-01", endDate: "2027-11-30", monthlyRentCents: 145_050 }, currentLeaseEndDate: "2026-11-30",
        heldCreditCents: 50_000, voucherSplitCleared: false, rentStepsNotCarried: 0, unpostedChangeoverMonth: "2026-12-01",
      },
    };
    await click(byId("renew-lease-lease-1"));
    expect((document.getElementById("renew-lease-start") as HTMLInputElement).value).toBe("2026-12-01");
    await type("renew-lease-end", "2027-11-30");
    await type("renew-lease-rent", "14o0");
    expect((byId("button-renew-lease-submit") as HTMLButtonElement).disabled, "an unreadable rent is not dropped").toBe(true);
    await type("renew-lease-rent", "1,450.50");
    await click(byId("button-renew-lease-submit"));
    expect(posted("/api/leases/lease-1/renew")).toEqual([{ newStartDate: "2026-12-01", newEndDate: "2027-11-30", newMonthlyRentCents: 145_050 }]);
    expect(document.body.textContent).toContain("The current lease keeps charging rent through 2026-11-30");
    expect(byId("renew-lease-result")!.textContent).toContain("$500.00 the tenant paid ahead is held on the old lease");
    expect(byId("renew-lease-result")!.textContent).toContain("open each lease's ledger on the Rent roll and use Post part month");
  });

  it("a blank rent is left for the server, which keeps the rent in force", async () => {
    renewAnswer = { status: 422, body: { error: "UNPROCESSABLE", message: "This lease has already been renewed.", statusCode: 422 } };
    await click(byId("renew-lease-lease-1"));
    await type("renew-lease-end", "2027-11-30");
    await click(byId("button-renew-lease-submit"));
    expect(posted("/renew")).toEqual([{ newStartDate: "2026-12-01", newEndDate: "2027-11-30" }]);
    expect(byId("lease-action-error")!.textContent).toBe("This lease has already been renewed.");
  });
});
