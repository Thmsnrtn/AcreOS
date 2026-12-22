/**
 * What the borrower portal asks for (2026-12-22): the oldest unpaid payment,
 * and, when more than one is due, everything due.
 *
 * The property that matters is held against the posting's own rules: paying
 * the catch-up amount must leave nothing due.
 */
import { describe, expect, it } from "vitest";
import { installmentsDueCents, monthlyInterestCents } from "../../shared/notes/installmentDue";
import { portalAmountDue } from "../../server/services/borrower/portalAmountDue";
import { installmentAdvance, installmentsDueBy } from "../../server/services/notes/installmentAdvance";
import type { LedgerRow } from "../../server/services/notes/servicedPaymentAllocation";

const at = (day: string) => new Date(`${day}T00:00:00.000Z`);
const note = (over: Record<string, unknown> = {}) => ({
  monthlyPayment: "500.00", currentBalance: "10000.00", interestRate: "12", nextPaymentDate: at("2026-10-15") as Date | null, ...over,
});
const row = (id: number, amount: string, interestAmount: string, day = "2026-10-15"): LedgerRow => ({
  id, status: "completed", paymentMethod: "card", dueDate: at(day), amount, interestAmount,
});

describe("portalAmountDue", () => {
  it("counts a payment due today, and none due later", () => {
    expect(portalAmountDue(note(), [], 0, at("2026-11-14")).catchUp).toBeNull();
    expect(portalAmountDue(note(), [], 0, at("2026-11-15")).catchUp).toEqual({ installments: 2, amountCents: 100_000 });
    expect(portalAmountDue(note(), [], 0, at("2026-12-22")).catchUp).toEqual({ installments: 3, amountCents: 150_000 });
  });

  it("a due date on the 31st counts the same months the posting moves through", () => {
    const n = note({ nextPaymentDate: at("2027-01-31") });
    expect(portalAmountDue(n, [], 0, at("2027-02-28")).catchUp?.installments).toBe(2);
  });

  it("no due date, or nothing left to pay, offers no catch-up", () => {
    expect(portalAmountDue(note({ nextPaymentDate: null }), [], 0, at("2026-12-22")).catchUp).toBeNull();
    expect(portalAmountDue(note({ currentBalance: "0.00" }), [], 0, at("2026-12-22"))).toEqual({
      paymentCents: 0, alreadyPaidCents: 0, catchUp: null,
    });
  });

  it("paying the catch-up amount moves the note past every payment it names, part payments included", () => {
    const today = at("2026-12-22");
    for (const [paid, ledger] of [[0, []], [20_000, [row(1, "200.00", "100.00")]]] as const) {
      const due = portalAmountDue(note(), [...ledger], 2_500, today);
      expect(due.alreadyPaidCents).toBe(paid);
      const moved = installmentAdvance({
        appliedCents: due.catchUp!.amountCents - 2_500 + paid, scheduledCents: 50_000, nextPaymentDate: note().nextPaymentDate, paidAt: today,
      });
      expect(moved.installments).toBe(due.catchUp!.installments);
      expect(installmentsDueBy(moved.nextPaymentDate, today)).toBe(0);
    }
  });

  it("near the end of a loan a part payment is counted once", () => {
    // $510.00 left at 12%: one month's interest is $5.10. A part payment of
    // $300 covered it and $294.90 of principal, so $215.10 is left, and
    // $200 of the $500 payment.
    const n = note({ currentBalance: "215.10" });
    const due = portalAmountDue(n, [row(1, "300.00", "5.10")], 0, at("2026-10-20"));
    expect(due.paymentCents).toBe(20_000);
    // The next one asks for the rest, with that month's own interest.
    const rest = 21_510 - 20_000;
    expect(installmentsDueCents(n, 2, { amountCents: 30_000, interestCents: 510 })).toBe(
      20_000 + rest + monthlyInterestCents(rest, 1200),
    );
  });

  it("without a part payment the rule is what it was", () => {
    expect(installmentsDueCents(note(), 3)).toBe(150_000);
    expect(installmentsDueCents(note({ currentBalance: "67.12" }), 3)).toBe(6_779);
  });
});
