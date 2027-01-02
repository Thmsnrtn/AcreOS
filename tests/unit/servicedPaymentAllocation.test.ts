/**
 * Note hunt 2026-12-21, findings 1, 2, 4 and 5 — the pure rules.
 *
 * Every cent of a payment goes somewhere and is counted once; money covering
 * the payoff engine's number settles the note; an installment's interest is
 * taken once however many payments make it up; a debit is never more than what
 * is owed, and its parts always sum to its amount.
 */
import { describe, expect, it } from "vitest";
import {
  allocateServicedPayment,
  openInstallmentCredit,
  type LedgerRow,
  type ServicedAllocationInput,
} from "../../server/services/notes/servicedPaymentAllocation";
import { splitPaymentCents } from "../../server/services/notePaymentMath";
import { buildAchPaymentReceivedEventData } from "../../server/services/achAutopay";
import { buildBorrowerPaymentEventData } from "../../server/services/borrower/portalPaymentPosting";
import { installmentsDueCents, scheduledDebitParts, splitDebitIntoParts } from "../../shared/notes/installmentDue";

/** $10,000 at 12%, $500 a month: one month's interest is $100.00. */
const BIG: ServicedAllocationInput = {
  amountCents: 0,
  balanceCents: 1_000_000,
  annualRateBps: 1200,
  scheduledCents: 50_000,
  lateFeesOwedCents: 0,
  payoffInterestCents: null,
};

/** A small deterministic generator: the same cases on every run. */
function rng(seed: number) {
  let s = seed;
  return (max: number) => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((s / 2_147_483_648) * (max + 1));
  };
}

describe("every cent is accounted for", () => {
  it("principal + interest + late fee + residue === amount, over 20,000 cases", () => {
    const pick = rng(7);
    let settled = 0;
    let withResidue = 0;
    for (let i = 0; i < 20_000; i++) {
      const balanceCents = pick(3) === 0 ? pick(60_000) : pick(2_000_000);
      const scheduledCents = pick(9) === 0 ? null : pick(80_000);
      const lateFeesOwedCents = pick(1) ? 0 : pick(10_000);
      const near = balanceCents + lateFeesOwedCents + pick(60_000);
      const amountCents = pick(2) === 0 ? pick(90_000) : near;
      const input: ServicedAllocationInput = {
        amountCents,
        balanceCents,
        annualRateBps: pick(2400) / 2,
        scheduledCents,
        open: { amountCents: pick(30_000), interestCents: pick(20_000) },
        lateFeesOwedCents,
        lateFeesInPayoffCents: pick(1) ? lateFeesOwedCents : pick(lateFeesOwedCents),
        payoffInterestCents: amountCents >= balanceCents ? pick(50_000) : null,
      };
      const out = allocateServicedPayment(input);
      const parts = [out.principalCents, out.interestCents, out.lateFeeCents, out.residueCents];
      expect(parts.reduce((a, b) => a + b, 0), JSON.stringify(input)).toBe(amountCents);
      for (const p of parts) {
        expect(Number.isInteger(p) && p >= 0, JSON.stringify({ input, out })).toBe(true);
      }
      expect(out.principalCents).toBeLessThanOrEqual(balanceCents);
      expect(out.lateFeeCents).toBeLessThanOrEqual(lateFeesOwedCents);
      // Money is left over only when nothing at all is owed any more.
      if (out.residueCents > 0) {
        withResidue++;
        expect(out.principalCents).toBe(balanceCents);
        expect(out.lateFeeCents).toBe(lateFeesOwedCents);
      }
      // Covering the payoff always settles the note.
      if (
        input.payoffInterestCents !== null &&
        amountCents >= balanceCents + input.payoffInterestCents + lateFeesOwedCents
      ) {
        settled++;
        expect(out.principalCents, JSON.stringify(input)).toBe(balanceCents);
      }
    }
    // The population reached both branches.
    expect(settled).toBeGreaterThan(1_000);
    expect(withResidue).toBeGreaterThan(1_000);
  });

  it("the parts of a debit sum to the amount submitted, whatever the note says now, over 20,000 cases", () => {
    const pick = rng(11);
    for (let i = 0; i < 20_000; i++) {
      const amountCents = pick(120_000);
      const note = {
        monthlyPayment: (pick(90_000) / 100).toFixed(2),
        currentBalance: ((pick(5) === 0 ? pick(50_000) : pick(2_000_000)) / 100).toFixed(2),
        interestRate: (pick(2400) / 100).toFixed(2),
        serviceFee: pick(3) ? (pick(3_000) / 100).toFixed(2) : null,
        taxEscrowEnabled: pick(1) === 1,
        monthlyTaxEscrow: (pick(9_000) / 100).toFixed(2),
      };
      const p = splitDebitIntoParts(amountCents, note);
      expect(p.installmentCents + p.escrowCents + p.serviceFeeCents, JSON.stringify(note)).toBe(amountCents);
      expect(Math.min(p.installmentCents, p.escrowCents, p.serviceFeeCents)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("a payoff and a month are different totals; both sides of the gap are decided", () => {
  const pay = (amountCents: number, payoffInterestCents: number) =>
    allocateServicedPayment({ ...BIG, amountCents, payoffInterestCents });

  it("daily LOWER than monthly (10 days, $32.88 against $100.00)", () => {
    // The quoted payoff settles the note, with the quote's interest.
    expect(pay(1_003_288, 3_288)).toMatchObject({ principalCents: 1_000_000, interestCents: 3_288, residueCents: 0 });
    // Between the two: the payoff was covered, so the rest is left over. It
    // may not stop the note closing, and it is not extra interest.
    expect(pay(1_007_000, 3_288)).toMatchObject({ principalCents: 1_000_000, interestCents: 3_288, residueCents: 3_712 });
    // …and it is within what the note can take by either rule, so a lender
    // recording it by hand is not refused.
    expect(pay(1_007_000, 3_288).mostPayableCents).toBe(1_010_000);
    // One cent short of the payoff is an installment: monthly interest.
    expect(pay(1_003_287, 3_288)).toMatchObject({ interestCents: 10_000, principalCents: 993_287, residueCents: 0 });
  });

  it("daily HIGHER than monthly (45 days, $147.95 against $100.00)", () => {
    expect(pay(1_014_795, 14_795)).toMatchObject({ principalCents: 1_000_000, interestCents: 14_795, residueCents: 0 });
    // Between the two: nothing is left over; it is interest that accrued.
    expect(pay(1_012_000, 14_795)).toMatchObject({ principalCents: 1_000_000, interestCents: 12_000, residueCents: 0 });
    // The monthly rule's own total still closes the note, as before.
    expect(pay(1_010_000, 14_795)).toMatchObject({ principalCents: 1_000_000, interestCents: 10_000, residueCents: 0 });
    expect(pay(1_014_796, 14_795)).toMatchObject({ interestCents: 14_795, residueCents: 1 });
  });

  it("the last scheduled installment pays the month's interest like every other, with nothing left over", () => {
    // $67.12 left at 12%: $0.67 for the month, $0.20 for nine days.
    const last = allocateServicedPayment({ ...BIG, balanceCents: 6_712, amountCents: 6_779, payoffInterestCents: 20 });
    expect(last).toMatchObject({ principalCents: 6_712, interestCents: 67, residueCents: 0 });
    // A full $500 against it is an overpayment, measured against the payoff.
    const over = allocateServicedPayment({ ...BIG, balanceCents: 6_712, amountCents: 50_000, payoffInterestCents: 20 });
    expect(over).toMatchObject({ principalCents: 6_712, interestCents: 20, residueCents: 43_268 });
  });

  it("late fees owed are part of the payoff, and nothing is left over while one is unpaid", () => {
    const withFee = { ...BIG, lateFeesOwedCents: 2_500, payoffInterestCents: 3_288 };
    expect(allocateServicedPayment({ ...withFee, amountCents: 1_005_788 })).toMatchObject({
      principalCents: 1_000_000, interestCents: 3_288, lateFeeCents: 2_500, residueCents: 0,
    });
    // A small balance: $80 covers $67.79 of loan; the rest goes to the fee.
    expect(
      allocateServicedPayment({ ...BIG, balanceCents: 6_712, amountCents: 8_000, lateFeesOwedCents: 2_500, payoffInterestCents: 67 }),
    ).toMatchObject({ principalCents: 6_712, interestCents: 67, lateFeeCents: 1_221, residueCents: 0 });
  });

  it("an ordinary installment is the shared monthly split, unchanged", () => {
    const split = splitPaymentCents({ paymentAmountCents: 50_000, currentBalanceCents: 1_000_000, annualRateBps: 1200 });
    expect(allocateServicedPayment({ ...BIG, amountCents: 50_000 })).toMatchObject(split);
  });
});

describe("money already put toward an installment", () => {
  const DUE = new Date("2026-09-01T12:00:00Z");
  let id = 0;
  const row = (amount: string, interest: string, over: Partial<LedgerRow> = {}): LedgerRow => ({
    id: ++id, status: "completed", paymentMethod: "check", dueDate: DUE, amount, interestAmount: interest, ...over,
  });

  it("adds part payments on the same due date, and only those", () => {
    const rows = [
      row("30.00", "30.00"),
      row("20.00", "20.00", { dueDate: new Date("2026-09-01T00:00:00Z") }),
      row("40.00", "40.00", { dueDate: new Date("2026-08-01T12:00:00Z") }),
      row("40.00", "40.00", { status: "failed" }),
      row("-40.00", "-40.00", { paymentMethod: "ach_return" }),
    ];
    expect(openInstallmentCredit(rows, DUE, 10_000)).toEqual({ amountCents: 5_000, interestCents: 5_000 });
  });

  it("a refunded part payment no longer counts", () => {
    const rows = [row("50.00", "50.00"), row("-50.00", "-50.00", { paymentMethod: "card_refund" })];
    expect(openInstallmentCredit(rows, DUE, 10_000)).toEqual({ amountCents: 0, interestCents: 0 });
  });

  it("a payment that completed the installment says nothing about the next one", () => {
    expect(openInstallmentCredit([row("100.00", "50.00")], DUE, 10_000)).toEqual({ amountCents: 0, interestCents: 0 });
  });

  it("no due date or no schedule: nothing to add to", () => {
    expect(openInstallmentCredit([row("50.00", "50.00")], null, 10_000).amountCents).toBe(0);
    expect(openInstallmentCredit([row("50.00", "50.00")], DUE, null).amountCents).toBe(0);
  });
});

describe("what one installment asks for", () => {
  const note = { monthlyPayment: "500.00", currentBalance: "10000.00", interestRate: "12", serviceFee: "15.00", taxEscrowEnabled: true, monthlyTaxEscrow: "40.00" };

  it("is the monthly payment, capped at the balance plus a month's interest", () => {
    expect(installmentsDueCents(note, 1)).toBe(50_000);
    expect(installmentsDueCents({ ...note, currentBalance: "67.12" }, 1)).toBe(6_779);
    expect(installmentsDueCents({ ...note, currentBalance: "0" }, 1)).toBe(0);
  });

  it("a debit carries the fee and escrow on top, and a note with nothing left carries nothing", () => {
    expect(scheduledDebitParts(note)).toEqual({ installmentCents: 50_000, escrowCents: 4_000, serviceFeeCents: 1_500 });
    expect(scheduledDebitParts({ ...note, currentBalance: "0" })).toEqual({ installmentCents: 0, escrowCents: 0, serviceFeeCents: 0 });
  });

  it("a debit submitted before the terms changed still sums: installment, then escrow, then the fee", () => {
    expect(splitDebitIntoParts(55_500, note)).toEqual({ installmentCents: 50_000, escrowCents: 4_000, serviceFeeCents: 1_500 });
    expect(splitDebitIntoParts(54_300, note)).toEqual({ installmentCents: 50_000, escrowCents: 4_000, serviceFeeCents: 300 });
    expect(splitDebitIntoParts(49_000, note)).toEqual({ installmentCents: 49_000, escrowCents: 0, serviceFeeCents: 0 });
    // More than the terms ask for stays with the installment, never the fee.
    expect(splitDebitIntoParts(80_000, note)).toEqual({ installmentCents: 74_500, escrowCents: 4_000, serviceFeeCents: 1_500 });
  });
});

describe("payment.received says what the payment did, not how big it was", () => {
  const facts = {
    organizationId: 1, noteId: 2, paymentId: 3, amountCents: 5_000, principalCents: 5_000, interestCents: 0, lateFeeCents: 0,
    scheduledPaymentCents: 10_000, dueDate: null, paymentDate: new Date("2026-09-01T12:00:00Z"), remainingBalanceCents: 995_000,
  };
  const card = { ...facts, paymentMethod: "card", source: "borrower_portal" };
  const nobody = { borrowerName: null, borrowerEmail: null, orgName: null, onTimeStreak: null, nextDueDate: null };

  it("a second half that completes the installment is not a partial payment", () => {
    expect(buildBorrowerPaymentEventData({ ...card, installmentSettled: true })).toMatchObject({ isPartial: false, isFullPayment: true });
    expect(buildBorrowerPaymentEventData({ ...card, installmentSettled: false })).toMatchObject({ isPartial: true, isFullPayment: false });
  });

  it("the capped last debit that closes the note is not a partial payment", () => {
    expect(buildAchPaymentReceivedEventData({ ...facts, remainingBalanceCents: 0 }, nobody)).toMatchObject({ isPartial: false, isPaidOff: true });
    expect(buildAchPaymentReceivedEventData(facts, nobody)).toMatchObject({ isPartial: true, isPaidOff: false });
  });
});
