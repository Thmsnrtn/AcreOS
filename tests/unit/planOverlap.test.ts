import { describe, expect, it } from "vitest";
import { paidForTimeFrom } from "../../server/services/refunds/planOverlap";

const DAY = 86_400;
const period = { start: 0, end: 30 * DAY };

describe("what an invoice charged for the time after a newer plan started", () => {
  it("is the part of the period that was left, rounded up to a whole cent", () => {
    expect(paidForTimeFrom(4900, [{ amount: 4900, period }], 10 * DAY)).toBe(3267); // 3266.67
    expect(paidForTimeFrom(3000, [{ amount: 3000, period }], 10 * DAY)).toBe(2000); // exact: no extra cent
  });

  it("is everything when the period starts later, and nothing when it is over", () => {
    expect(paidForTimeFrom(4900, [{ amount: 4900, period }], -DAY)).toBe(4900);
    expect(paidForTimeFrom(4900, [{ amount: 4900, period }], 30 * DAY)).toBe(0);
  });

  it("counts each line by its own period, and credit lines against it", () => {
    const lines = [
      { amount: -2450, period: { start: 15 * DAY, end: 30 * DAY } }, // unused time of a smaller plan
      { amount: 5000, period: { start: 15 * DAY, end: 30 * DAY } },
      { amount: 2000, period: { start: 20 * DAY, end: 30 * DAY } }, // seats added later
    ];
    // From day 25: a third of the first two (850), half of the seats (1000).
    expect(paidForTimeFrom(4550, lines, 25 * DAY)).toBe(1850);
  });

  it("gives back a share of what was PAID: tax up, discount and account credit down, never above the payment", () => {
    expect(paidForTimeFrom(5390, [{ amount: 4900, period }], 15 * DAY)).toBe(2695);
    expect(paidForTimeFrom(1000, [{ amount: 4900, period }], 15 * DAY)).toBe(500);
    // A discount on one line only changes how much that line weighs.
    const lines = [
      { amount: 1000, discount_amounts: [{ amount: 1000 }], period },
      { amount: 1000, period: { start: 0, end: 20 * DAY } },
    ];
    expect(paidForTimeFrom(1000, lines, 10 * DAY)).toBe(500);
    // A credit for time already used cannot push it past the payment.
    expect(paidForTimeFrom(500, [{ amount: -500, period: { start: 0, end: DAY } }, { amount: 1000, period }], 0)).toBeLessThanOrEqual(500);
    expect(paidForTimeFrom(500, [{ amount: -500, period: { start: 0, end: DAY } }, { amount: 1000, period }], DAY)).toBe(500);
  });

  it.each([
    ["no lines", 4900, []],
    ["a line without a period", 4900, [{ amount: 4900, period: null }]],
    ["one bad line among good ones", 4900, [{ amount: 4900, period }, { amount: 100 }]],
    ["a period that ends before it starts", 4900, [{ amount: 4900, period: { start: 10, end: 5 } }]],
    ["lines that add up to nothing", 4900, [{ amount: 4900, period }, { amount: -4900, period }]],
    ["an amount that is not a number", Number.NaN, [{ amount: 4900, period }]],
  ])("is not known: %s", (_name, paid, lines) => {
    expect(paidForTimeFrom(paid, lines, DAY)).toBeNull();
  });
});
