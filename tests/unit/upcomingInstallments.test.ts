/**
 * The one pay-down behind Finance > Portfolio and Finance > Forecast.
 *
 * Portfolio used today's balance for all 12 months, so $500 left at $300 a
 * month was shown as $3,600 of income to come.
 */
import { describe, expect, it } from "vitest";
import { LONGEST_NOTE_MONTHS, upcomingInstallments, type InstallmentNote } from "../../server/services/notes/upcomingInstallments";
import { calculateAmortizationSchedule } from "../../server/storage/noteRepo";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const TODAY = day("2026-12-30");
const note = (over: Partial<InstallmentNote> = {}): InstallmentNote => ({
  currentBalance: "500", interestRate: "9", monthlyPayment: "300",
  nextPaymentDate: day("2027-01-15"), maturityDate: day("2030-01-15"), ...over,
});
const plan = (over: Partial<InstallmentNote> = {}, count = 12, today = TODAY) => upcomingInstallments(note(over), today, count);
const months = (p: ReturnType<typeof plan>) => p.installments.map((i) => i.month);

describe("a note pays down and stops", () => {
  it("$500 at 9% and $300 a month is two payments, $505.28 in all", () => {
    const p = plan();
    expect(p).toEqual({
      installments: [
        { month: "2027-01", principalCents: 29_625, interestCents: 375 },
        { month: "2027-02", principalCents: 20_375, interestCents: 153 },
      ],
      atMaturity: null,
      balanceCents: 0,
    });
  });

  it("follows the stored schedule to within a cent a row, and never leaves a remainder at maturity", () => {
    const schedule = calculateAmortizationSchedule(10_000, 9.875, 60, 211.87, day("2026-12-15"), day("2027-01-15"));
    const p = plan({ currentBalance: "10000", interestRate: "9.875", monthlyPayment: "211.87", maturityDate: day("2031-12-15") }, LONGEST_NOTE_MONTHS);
    expect(p.installments).toHaveLength(60);
    expect(p.atMaturity).toBeNull();
    expect(p.installments.reduce((s, i) => s + i.principalCents, 0)).toBe(1_000_000);
    p.installments.slice(0, 59).forEach((row, i) => {
      expect(Math.abs(row.interestCents - Math.round(schedule[i].interest * 100))).toBeLessThanOrEqual(1);
    });
    for (const row of p.installments) expect(Number.isInteger(row.principalCents) && Number.isInteger(row.interestCents)).toBe(true);
  });

  it("the last installment takes up what rounding left, rather than calling a few dollars a lump sum", () => {
    const p = plan({ currentBalance: "1000", interestRate: "0", monthlyPayment: "333", maturityDate: day("2027-03-15") });
    expect(p.installments.map((i) => i.principalCents)).toEqual([33_300, 33_300, 33_400]);
    expect(p).toMatchObject({ atMaturity: null, balanceCents: 0 });
  });

  it("zero interest is all principal", () => {
    const p = plan({ interestRate: "0", currentBalance: "700" });
    expect(p.installments.map((i) => [i.principalCents, i.interestCents])).toEqual([[30_000, 0], [30_000, 0], [10_000, 0]]);
  });
});

describe("lump sums, late notes and notes that never pay off", () => {
  it("interest-only: interest each month, and the whole balance at maturity, kept apart", () => {
    const p = plan({ currentBalance: "100000", interestRate: "12", monthlyPayment: "1000", maturityDate: day("2027-04-15") });
    expect(p.installments).toEqual(["01", "02", "03", "04"].map((m) => ({ month: `2027-${m}`, principalCents: 0, interestCents: 100_000 })));
    expect(p.atMaturity).toEqual({ month: "2027-04", cents: 10_000_000 });
  });

  it("a balloon is what the installments leave", () => {
    const p = plan({ currentBalance: "10000", interestRate: "0", monthlyPayment: "300", maturityDate: day("2027-03-15") });
    expect(p.installments).toHaveLength(3);
    expect(p.atMaturity).toEqual({ month: "2027-03", cents: 910_000 });
  });

  it("a note already past maturity owes its balance now and has no installments", () => {
    const p = plan({ nextPaymentDate: day("2026-06-15"), maturityDate: day("2026-08-15") });
    expect(p.installments).toEqual([]);
    expect(p.atMaturity).toEqual({ month: "2026-08", cents: 50_000 });
  });

  it("a payment smaller than the interest brings in the payment, not the interest, and does not grow the balance", () => {
    const p = plan({ currentBalance: "10000", interestRate: "12", monthlyPayment: "50", maturityDate: null }, LONGEST_NOTE_MONTHS);
    expect(p.installments).toHaveLength(LONGEST_NOTE_MONTHS);
    expect(p.installments.every((i) => i.principalCents === 0 && i.interestCents === 5_000)).toBe(true);
    expect(p).toMatchObject({ balanceCents: 1_000_000, atMaturity: null });
  });

  it("no monthly payment, no balance, or unreadable figures give no installments", () => {
    expect(plan({ monthlyPayment: "0" })).toMatchObject({ installments: [], atMaturity: { month: "2030-01", cents: 50_000 } });
    expect(plan({ currentBalance: "0" })).toEqual({ installments: [], atMaturity: null, balanceCents: 0 });
    expect(plan({ monthlyPayment: "x", interestRate: "x", maturityDate: null })).toMatchObject({ installments: [], atMaturity: null });
  });

  it("a late note picks up at its next due day on the balance it still owes, and loses nothing", () => {
    // Three months behind: the missed months are not income already in, or money gone.
    const p = plan({ nextPaymentDate: day("2026-10-01") });
    expect(months(p)).toEqual(["2027-01", "2027-02"]);
    expect(p.installments.reduce((s, i) => s + i.principalCents, 0)).toBe(50_000);
    expect(months(plan({ nextPaymentDate: day("2026-10-31") }))[0]).toBe("2026-12"); // the 31st is still to come
    expect(months(plan({ nextPaymentDate: day("2026-10-31") }, 1, day("2027-02-28")))).toEqual(["2027-02"]);
    expect(months(plan({ nextPaymentDate: TODAY }))[0]).toBe("2026-12"); // due today
    expect(months(plan({ nextPaymentDate: null }))[0]).toBe("2026-12");
    expect(months(plan({ nextPaymentDate: day("2027-05-01") }))[0]).toBe("2027-05");
  });
});
