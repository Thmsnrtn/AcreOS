/**
 * DEFECT-0185, founder clarification 2026-12-12: a lump-sum payment advances
 * next_payment_date by the whole installments it funds — up to those already
 * due; a payment ahead of schedule moves one, as before. Hand-computed dates.
 */
import { describe, it, expect } from "vitest";
import { installmentAdvance, markInstallmentsPaid } from "../../server/services/notes/installmentAdvance";

const d = (iso: string) => new Date(`${iso}T12:00:00Z`);
const iso = (x: Date | null) => (x ? x.toISOString().slice(0, 10) : null);
const run = (appliedCents: number, next: string | null, paid: string, scheduledCents: number | null = 80000) => {
  const r = installmentAdvance({ appliedCents, scheduledCents, nextPaymentDate: next ? d(next) : null, paidAt: d(paid) });
  return [r.installments, iso(r.nextPaymentDate)];
};

describe("installmentAdvance", () => {
  it("a catch-up of three missed installments moves three", () => {
    expect(run(240000, "2099-01-15", "2099-03-20")).toEqual([3, "2099-04-15"]);
  });
  it("…and two and a half installments' worth moves two (whole installments only)", () => {
    expect(run(200000, "2099-01-15", "2099-03-20")).toEqual([2, "2099-03-15"]);
  });
  it("one installment's worth moves one, behind or not", () => {
    expect(run(80000, "2099-01-15", "2099-03-20")).toEqual([1, "2099-02-15"]);
    expect(run(80000, "2099-03-15", "2099-03-10")).toEqual([1, "2099-04-15"]);
  });
  it("no further than the installments already due: paying a year ahead moves one, exactly as before", () => {
    expect(run(80000 * 12, "2099-03-15", "2099-03-10")).toEqual([1, "2099-04-15"]);
    // Three due by Mar 20 (Jan, Feb, Mar 15); twelve funded → three.
    expect(run(80000 * 12, "2099-01-15", "2099-03-20")).toEqual([3, "2099-04-15"]);
  });
  it("an installment due on the payment's own day counts as due", () => {
    expect(run(240000, "2099-01-15", "2099-03-15")).toEqual([3, "2099-04-15"]);
    expect(run(240000, "2099-01-15", "2099-03-14")).toEqual([2, "2099-03-15"]);
  });
  it("a payment short of one installment moves nothing", () => {
    expect(run(79999, "2099-01-15", "2099-03-20")).toEqual([0, null]);
  });
  it("steps one month at a time, clamping at month end the way the late-fee walk does", () => {
    // Jan 31 → Feb 28 → Mar 28 (not Mar 31): the same key the walk produces.
    expect(run(240000, "2099-01-31", "2099-04-01")).toEqual([3, "2099-04-28"]);
  });
  it("a legacy note with no schedule amount, or no due date, moves one from where it stands", () => {
    expect(run(500000, "2099-01-15", "2099-03-20", null)).toEqual([1, "2099-02-15"]);
    expect(run(80000, null, "2099-03-20")).toEqual([1, "2099-04-20"]);
  });
  it("marks exactly that many pending schedule rows paid, in order", () => {
    const rows = [
      { paymentNumber: 1, status: "paid" },
      { paymentNumber: 2, status: "pending" },
      { paymentNumber: 3, status: "pending" },
      { paymentNumber: 4, status: "pending" },
    ];
    expect(markInstallmentsPaid(rows, 2).map((r) => r.status)).toEqual(["paid", "paid", "paid", "pending"]);
    expect(markInstallmentsPaid(rows, 0)).toEqual(rows);
  });
});
