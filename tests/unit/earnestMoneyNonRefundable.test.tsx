// @vitest-environment jsdom
/**
 * Earnest money: the page tells the truth about the refundable-until date.
 *
 * Nothing ever rewrites a stored "held" when its date passes, so until
 * 2026-12-21 a deposit lost a week ago read "Held — refundable · 7d overdue", the
 * Non-refundable filter was always empty, and a failed at-risk read looked like
 * "nothing at risk". Days were also counted from an instant, so US evenings read
 * a day early. The real page, in a US time zone, at 8pm.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <main>{children}</main> }));
// The filter as a native select: Radix's needs pointer APIs jsdom lacks.
vi.mock("../../client/src/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: React.PropsWithChildren<{ value: string; onValueChange: (v: string) => void }>) => (
    <select data-testid="status-filter" value={value} onChange={(e) => onValueChange(e.target.value)}>{children}</select>
  ),
  SelectTrigger: () => null, SelectValue: () => null,
  SelectContent: ({ children }: React.PropsWithChildren) => <>{children}</>,
  SelectItem: ({ value, children }: React.PropsWithChildren<{ value: string }>) => <option value={value}>{children}</option>,
}));

import EarnestMoneyPage from "../../client/src/pages/earnest-money";
import { calendarDaysUntil, todayForInput } from "../../client/src/lib/calendar-date";

const TZ = process.env.TZ;
const hold = (ref: string, refundableUntilAt: string, amountCents: number, status = "held") => ({
  id: ref, dealId: null, propertyId: null, amountCents, titleCompany: "SYNTHETIC Title", referenceNumber: ref,
  depositedAt: "2026-12-01", inspectionPeriodDays: 7, refundableUntilAt, status, statusChangedAt: null, finalDispositionAmountCents: null, notes: null,
});
const HOLDS = [
  hold("REF-PAST", "2026-12-08", 100_000),
  hold("REF-LAST-DAY", "2026-12-15", 200_000),
  hold("REF-THREE", "2026-12-18", 300_000),
  hold("REF-FAR", "2027-02-01", 400_000),
  hold("REF-RELEASED", "2026-12-08", 500_000, "released_to_seller"),
];
let atRiskFails = false;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  process.env.TZ = "America/Los_Angeles";
  // Dec 15, 8pm in Los Angeles; already Dec 16 in UTC.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-16T04:00:00Z") });
  atRiskFails = false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname.endsWith("/at-risk")) {
      if (atRiskFails) return new Response("{}", { status: 500 });
      // As the server does: every "held" row up to the horizon, past ones included.
      return new Response(JSON.stringify({ holds: HOLDS.slice(0, 3), totalAtRiskCents: 600_000 }));
    }
    const status = url.searchParams.get("status");
    return new Response(JSON.stringify({ holds: HOLDS.filter((h) => !status || h.status === status) }));
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ;
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
async function mount() {
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><EarnestMoneyPage /></QueryClientProvider>,
  ));
  await settle();
}
const card = (ref: string) => container.querySelector(`[data-testid="card-emd-${ref}"]`)?.textContent ?? null;
async function filter(value: string) {
  const select = container.querySelector<HTMLSelectElement>('[data-testid="status-filter"]')!;
  await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
}

describe("earnest money past its refundable-until date", () => {
  it("runs in the zone it claims to (vacuity)", () => {
    expect(new Date().getDate()).toBe(15);
    expect(new Date().toISOString().slice(0, 10)).toBe("2026-12-16");
  });

  it("reads Non-refundable once the day is over, and refundable through the last day", async () => {
    await mount();
    expect(card("REF-PAST")).toContain("Non-refundable");
    expect(card("REF-PAST")).toContain("ended 7d ago");
    expect(card("REF-PAST")).not.toContain("Held");
    expect(card("REF-LAST-DAY")).toContain("Held — refundable");
    expect(card("REF-LAST-DAY")).toContain("Dec 15, 2026(today)");
    expect(card("REF-THREE")).toContain("Deposited Dec 1, 2026");
    expect(card("REF-THREE")).toContain("(3d left)");
  });

  it("the Non-refundable and Held filters sort by what is shown", async () => {
    await mount();
    await filter("non_refundable");
    expect(card("REF-PAST")).toContain("Non-refundable");
    for (const ref of ["REF-LAST-DAY", "REF-THREE", "REF-FAR", "REF-RELEASED"]) expect(card(ref), ref).toBeNull();
    await filter("held");
    expect(card("REF-PAST")).toBeNull();
    for (const ref of ["REF-LAST-DAY", "REF-THREE", "REF-FAR"]) expect(card(ref), ref).toContain("Held");
    await filter("released_to_seller");
    expect(card("REF-RELEASED")).toContain("Released");
  });

  it("the at-risk banner counts only deposits still refundable", async () => {
    await mount();
    const banner = container.querySelector('[data-testid="emd-at-risk"]')!.textContent!;
    expect(banner).toContain("2 EMDs becoming non-refundable");
    expect(banner).toContain("$5,000 at risk");
    expect(banner).not.toContain("REF-PAST");
  });

  it("a failed at-risk read says so instead of showing nothing at risk", async () => {
    atRiskFails = true;
    await mount();
    expect(container.querySelector('[data-testid="emd-at-risk-error"]')?.textContent).toContain("Couldn't load deposits about to become non-refundable");
  });

  it("states no customer loss: RangeMeridian has no such record", async () => {
    await mount();
    const warning = container.querySelector('[aria-label="Wire fraud prevention reminder"]')!.textContent!;
    expect(warning).toContain("verify routing + account by voice");
    expect(warning).not.toMatch(/\$\s?\d|has lost|customers/i);
  });

  it("counts calendar days, and today is the viewer's day", () => {
    const evening = new Date("2026-12-16T04:00:00Z");
    expect(todayForInput(evening)).toBe("2026-12-15");
    expect(calendarDaysUntil("2026-12-15", evening)).toBe(0);
    expect(calendarDaysUntil("2026-12-14", evening)).toBe(-1);
    // Across the November clock change, where a day is 25 hours.
    expect(calendarDaysUntil("2026-11-02", new Date("2026-10-31T07:30:00Z"))).toBe(2);
    expect(calendarDaysUntil("2026-02-30", evening)).toBeNull();
    expect(calendarDaysUntil(null, evening)).toBeNull();
  });
});
