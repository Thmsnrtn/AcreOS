/**
 * How a borrower notice names the amount, word for word (2027-01-02).
 *
 * One whole payment with no fee reads as it always did. The other three forms
 * exist because "your payment of $500.00" is untrue when part of it is paid, or
 * when several are due.
 */
import { describe, expect, it } from "vitest";
import { buildBorrowerNotice, buildBorrowerSmsText, type BorrowerNoticeAmount, type BorrowerNoticeStage } from "../../server/services/borrowerNotices";

const AMOUNTS: Record<string, BorrowerNoticeAmount> = {
  whole: { paymentsCents: 50_000, lateFeesCents: 0, several: false, partPaid: false },
  partPaid: { paymentsCents: 30_000, lateFeesCents: 0, several: false, partPaid: true },
  several: { paymentsCents: 200_000, lateFeesCents: 0, several: true, partPaid: false },
  severalPartPaid: { paymentsCents: 180_000, lateFeesCents: 0, several: true, partPaid: true },
};
const input = (amountDue: BorrowerNoticeAmount | null) => ({
  borrowerName: "Bo", amountDue, currentBalance: "8000.00", dueDate: new Date("2026-12-01T12:00:00Z"), daysLate: 99, lenderName: "Acme Land",
});
const D = "December 1, 2026";

const SENTENCES: Record<BorrowerNoticeStage, Record<string, string>> = {
  upcoming: {
    whole: `This is a courtesy reminder that your payment of $500.00 is due ${D}.`,
    partPaid: `This is a courtesy reminder that the remaining $300.00 of your payment is due ${D}.`,
    several: `This is a courtesy reminder that your payments totaling $2000.00, the first due ${D}, are due.`,
    severalPartPaid: `This is a courtesy reminder that the remaining $1800.00 of your payments, the first due ${D}, is due.`,
  },
  due: {
    whole: `Your payment of $500.00 is due ${D}.`,
    partPaid: `The remaining $300.00 of your payment is due ${D}.`,
    several: `Your payments totaling $2000.00, the first due ${D}, are due.`,
    severalPartPaid: `The remaining $1800.00 of your payments, the first due ${D}, is due.`,
  },
  late: {
    whole: `Your payment of $500.00 was due ${D} and has not been received. Your account is 99 day(s) past due.`,
    partPaid: `The remaining $300.00 of your payment was due ${D} and has not been received. Your account is 99 day(s) past due.`,
    several: `Your payments totaling $2000.00, the first due ${D}, have not been received. Your account is 99 day(s) past due.`,
    severalPartPaid: `The remaining $1800.00 of your payments, the first due ${D}, has not been received. Your account is 99 day(s) past due.`,
  },
  final_warning: {
    whole: `Your payment of $500.00 was due ${D} and remains unpaid. Your account is now 99 day(s) past due.`,
    partPaid: `The remaining $300.00 of your payment was due ${D} and remains unpaid. Your account is now 99 day(s) past due.`,
    several: `Your payments totaling $2000.00, the first due ${D}, remain unpaid. Your account is now 99 day(s) past due.`,
    severalPartPaid: `The remaining $1800.00 of your payments, the first due ${D}, remains unpaid. Your account is now 99 day(s) past due.`,
  },
  demand_letter: {
    whole: `Your account is 99 day(s) past due. Your payment of $500.00, due ${D}, has not been received.`,
    partPaid: `Your account is 99 day(s) past due. The remaining $300.00 of your payment, due ${D}, has not been received.`,
    several: `Your account is 99 day(s) past due. Your payments totaling $2000.00, the first due ${D}, have not been received.`,
    severalPartPaid: `Your account is 99 day(s) past due. The remaining $1800.00 of your payments, the first due ${D}, has not been received.`,
  },
};

describe("the sentence that names the amount", () => {
  const cases = Object.entries(SENTENCES).flatMap(([stage, by]) => Object.entries(by).map(([amount, says]) => [stage as BorrowerNoticeStage, amount, says] as const));

  it.each(cases)("%s, %s", (stage, amount, says) => {
    const lines = buildBorrowerNotice(stage, input(AMOUNTS[amount])).text.split("\n").map((l) => l.trim());
    expect(lines).toContain(says);
    expect(lines.join("\n")).not.toContain("Amount due:");
  });

  it.each(Object.keys(SENTENCES) as BorrowerNoticeStage[])("%s: late fees get a line whose parts add up", (stage) => {
    const { text } = buildBorrowerNotice(stage, input({ ...AMOUNTS.several, lateFeesCents: 2_550 }));
    expect(text).toContain("Amount due: $2025.50 ($2000.00 in payments and $25.50 in late fees).");
  });

  it("an amount nobody could work out is named in words, never as $0.00", () => {
    const { text } = buildBorrowerNotice("late", input(null));
    expect(text).toContain(`Your scheduled payment was due ${D} and has not been received.`);
    expect(text).not.toContain("$0.00");
  });
});

describe("the text message", () => {
  const fee = { ...AMOUNTS.whole, lateFeesCents: 2_500 };
  it.each([
    ["upcoming", AMOUNTS.whole, "Acme Land: reminder, your $500.00 payment is coming due."],
    ["upcoming", AMOUNTS.partPaid, "Acme Land: reminder, $300.00 is coming due on your loan."],
    ["upcoming", AMOUNTS.several, "Acme Land: reminder, $2000.00 is due on your loan."],
    ["upcoming", fee, "Acme Land: reminder, $525.00 is coming due on your loan."],
    ["due", AMOUNTS.whole, "Acme Land: your $500.00 payment is due today."],
    ["due", AMOUNTS.partPaid, "Acme Land: $300.00 is due today on your loan."],
    ["due", AMOUNTS.severalPartPaid, "Acme Land: $1800.00 is due on your loan."],
    ["due", fee, "Acme Land: $525.00 is due today on your loan."],
  ] as const)("%s (%#)", (stage, amount, says) => {
    expect(buildBorrowerSmsText(stage, input(amount)).text).toContain(says);
  });
});
