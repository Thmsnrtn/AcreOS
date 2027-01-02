// @vitest-environment jsdom
/**
 * Recording earnest money asks for the contract's own refundable-until date.
 *
 * The form asked for the deposit day and a number of days, and the page then
 * showed the sum as the last safe day. The real page: the date is typed, or
 * taken from the contract date on the deal plus the days typed; it is never
 * worked out from the deposit day; and each deposit still held can have it changed.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast: (...a: unknown[]) => toast(...a) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <main>{children}</main> }));
// The picker by its contract: the chosen deal's number, and a way to choose another.
vi.mock("@/components/record-pickers", () => ({
  DealCombobox: ({ value, onChange }: { value: number | null; onChange: (id: number) => void }) => (
    <button type="button" data-testid="pick-deal-6" onClick={() => onChange(6)}>{value ?? "none"}</button>
  ),
}));

import EarnestMoneyPage from "@/pages/earnest-money";
import { contractDateOf, countedFromDeposit, lastRefundableDay } from "@/lib/earnest-money-deal";
import { queryClient } from "@/lib/queryClient";

const hold = (id: string, over: object = {}) => ({
  id, dealId: 5, propertyId: null, amountCents: 100_000, titleCompany: "SYNTHETIC Title", referenceNumber: id,
  depositedAt: "2027-03-04", inspectionPeriodDays: 10, refundableUntilAt: "2027-03-14", status: "held",
  statusChangedAt: null, finalDispositionAmountCents: null, notes: null, createdAt: "2026-12-20T10:00:00.000Z", ...over,
});
let holds: Array<ReturnType<typeof hold>>;
let contracts: Record<number, unknown>;
let refuse: { status: number; body: object } | null;
let writes: Array<{ method: string; url: string; body: Record<string, unknown> }>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-04T17:00:00Z") });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  toast.mockReset();
  queryClient.clear();
  holds = [];
  contracts = { 5: [{ status: "draft", originalContractDate: "2027-03-01" }], 6: [] };
  refuse = null;
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method !== "GET") {
      writes.push({ method, url, body: JSON.parse(String(init?.body ?? "{}")) });
      return refuse ? json(refuse.body, refuse.status) : json({ hold: {} });
    }
    const deal = /\/api\/deals\/(\d+)\/assignments$/.exec(url);
    if (deal) return contracts[Number(deal[1])] === "fails" ? json({ message: "no" }, 500) : json(contracts[Number(deal[1])]);
    if (url.includes("/api/earnest-money/at-risk")) return json({ holds: [], totalAtRiskCents: 0 });
    if (url.includes("/api/earnest-money")) return json({ holds });
    return json([]);
  }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.pushState({}, "", "/");
});

const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 2)); });
const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const tid = <T extends HTMLElement = HTMLElement>(id: string) => find<T>(`[data-testid="${id}"]`);
const click = async (id: string) => { await act(async () => tid(id)!.click()); await settle(); };
const type = async (selector: string, value: string) => {
  const el = find<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};
const until = () => find<HTMLInputElement>("#emd-refundable")!.value;
const open = async (url = "/earnest-money?dealId=5", form = true) => {
  window.history.pushState({}, "", url);
  await act(async () => root.render(<QueryClientProvider client={queryClient}><EarnestMoneyPage /></QueryClientProvider>));
  await settle();
  if (form) await click("record-emd-button");
};

describe("recording a deposit", () => {
  it("offers the contract date plus the days, and saves that date with the deposit day beside it", async () => {
    await open();
    expect(find<HTMLInputElement>("#emd-deposited")!.value).toBe("2027-03-04");
    expect(tid("emd-contract-date")!.textContent).toContain("Mar 1, 2027");
    expect(until(), "nothing is filled in until the person takes it").toBe("");
    await type("#emd-days", "10");
    expect(tid("emd-use-offered-date")!.textContent).toContain("Use Mar 11, 2027");
    expect(until()).toBe("");
    await click("emd-use-offered-date");
    expect(until()).toBe("2027-03-11");
    expect(tid("emd-use-offered-date")).toBeNull();
    await type("#emd-amount", "1000");
    await click("emd-record-submit");
    expect(writes).toEqual([{ method: "POST", url: "/api/earnest-money", body: { amountCents: 100_000, depositedAt: "2027-03-04", refundableUntilAt: "2027-03-11", inspectionPeriodDays: 10, dealId: 5 } }]);
  });

  it("a date typed over the offer is the one saved, without the days it isn't", async () => {
    await open();
    await type("#emd-days", "10");
    await type("#emd-refundable", "2027-03-20");
    await type("#emd-amount", "1000");
    await click("emd-record-submit");
    expect(writes[0].body).toMatchObject({ refundableUntilAt: "2027-03-20" });
    expect(writes[0].body).not.toHaveProperty("inspectionPeriodDays");
  });

  it("with no contract date there is nothing to offer, and it can't be recorded until the date is typed", async () => {
    await open("/earnest-money");
    expect(tid("emd-contract-date")).toBeNull();
    await type("#emd-amount", "1000");
    expect(until()).toBe("");
    expect(tid<HTMLButtonElement>("emd-record-submit")!.disabled).toBe(true);
    await type("#emd-refundable", "2027-03-11");
    expect(tid<HTMLButtonElement>("emd-record-submit")!.disabled).toBe(false);
  });

  it("another deal has another contract: the date taken from the last one goes", async () => {
    await open();
    await type("#emd-days", "10");
    await click("emd-use-offered-date");
    await click("pick-deal-6");
    expect(until()).toBe("");
    expect(tid("emd-contract-date")).toBeNull();
  });

  it("says so when the contract date can't be read", async () => {
    contracts[5] = "fails";
    await open();
    await vi.waitFor(async () => { await settle(); expect(tid("emd-contract-date-error")?.textContent).toContain("Couldn't read the contract date"); }, { timeout: 10_000 });
    expect(tid("emd-contract-date")).toBeNull();
  }, 20_000);
});

describe("a deposit already recorded", () => {
  it("can have its date changed while it is held, and only then", async () => {
    holds = [hold("H1"), hold("H2", { status: "released_to_seller" }), hold("H3", { status: "non_refundable" })];
    await open("/earnest-money", false);
    expect(tid("emd-change-date-H1")).not.toBeNull();
    expect(tid("emd-change-date-H3")).toBeNull();
    await click("emd-change-date-H1");
    expect(tid<HTMLInputElement>("emd-new-date")!.value).toBe("2027-03-14");
    await type('[data-testid="emd-new-date"]', "2027-03-19");
    await click("emd-save-date");
    expect(writes).toEqual([{ method: "PATCH", url: "/api/earnest-money/H1", body: { refundableUntilAt: "2027-03-19" } }]);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Date changed", description: "Refundable until Mar 19, 2027." }));
    expect(tid("emd-new-date")).toBeNull();
  });

  it("a refused change says why and keeps the window open", async () => {
    holds = [hold("H1")];
    refuse = { status: 409, body: { error: "CONFLICT", message: "This deposit is no longer held." } };
    await open("/earnest-money", false);
    await click("emd-change-date-H1");
    await click("emd-save-date");
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn't change the date", description: expect.stringContaining("no longer held") }));
    expect(tid("emd-new-date")).not.toBeNull();
  });

  it("says its date was counted from the deposit day only when the record shows it", async () => {
    holds = [
      hold("OLD"),
      hold("CHANGED", { refundableUntilAt: "2027-03-11" }),
      hold("NEW", { createdAt: "2027-01-03T10:00:00.000Z" }),
      hold("UNDATED", { createdAt: undefined }),
      hold("RELEASED", { status: "released_to_seller" }),
    ];
    await open("/earnest-money", false);
    expect(tid("emd-counted-from-deposit-OLD")!.textContent).toContain("counted from the deposit day");
    for (const id of ["CHANGED", "NEW", "UNDATED", "RELEASED"]) expect(tid(`emd-counted-from-deposit-${id}`), id).toBeNull();
  });
});

describe("the rules behind it", () => {
  it("one contract date, or none", () => {
    const c = (originalContractDate: string | null, status = "draft") => ({ status, originalContractDate });
    expect(contractDateOf([c("2027-03-01"), c("2027-03-01"), c(null)])).toBe("2027-03-01");
    expect(contractDateOf([c("2027-03-01"), c("2027-03-02", "cancelled")])).toBe("2027-03-01");
    expect(contractDateOf([c("2027-03-01"), c("2027-03-02")])).toBeNull();
    expect(contractDateOf([c("soon")])).toBeNull();
    expect(contractDateOf(undefined)).toBeNull();
  });
  it("counts days from the contract, and only a number of days", () => {
    expect(lastRefundableDay("2027-02-20", "10")).toBe("2027-03-02");
    expect(lastRefundableDay("2027-02-20", "0")).toBe("2027-02-20");
    for (const days of ["", "ten", "-1", "1.5", "366"]) expect(lastRefundableDay("2027-02-20", days), days).toBeNull();
    expect(lastRefundableDay(null, "10")).toBeNull();
  });
  it("an old count is the deposit day plus the days", () => {
    const old = { depositedAt: "2026-12-01", inspectionPeriodDays: 7, refundableUntilAt: "2026-12-08", createdAt: "2026-12-01T09:00:00Z" };
    expect(countedFromDeposit(old)).toBe(true);
    expect(countedFromDeposit({ ...old, refundableUntilAt: "2026-12-09" })).toBe(false);
  });
});
