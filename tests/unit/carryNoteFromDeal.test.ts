/**
 * Close & Carry — deal → note field-mapping tests (Maren CPO #1).
 *
 * The lifecycle bridge's contract is the pure mapper `mapDealToNoteFields`:
 * given a closed seller-finance deal and the loan terms the operator typed, it
 * produces the seller-finance `notes` insert payload. These tests lock in the
 * field mapping a first customer notices in week one and the deal.id ↔
 * note.originatingDealId link integrity.
 *
 * 2026-12-28: these tests used to pin the defect. They read the buyer's down
 * payment, rate and term out of `deal.analysisResults`, which is the ROI
 * calculator's record of the investor's own PURCHASE (what they paid down, how
 * long they hold the land), and fell back to $0 down, 0% and 120 months. The
 * loan terms are now the operator's or the carry is refused.
 */
import { describe, it, expect } from "vitest";
import {
  mapDealToNoteFields,
  missingCarryTerms,
  type CarryableDeal,
  type CarryWithTerms,
} from "../../server/routes-notes";

function baseDeal(overrides: Partial<CarryableDeal> = {}): CarryableDeal {
  return {
    id: 42,
    organizationId: 7,
    propertyId: 99,
    status: "closed",
    type: "disposition",
    offerAmount: "20000",
    acceptedAmount: "25000",
    closingDate: "2026-01-15T00:00:00.000Z",
    ...overrides,
  };
}

/** What the operator typed. */
const TERMS: CarryWithTerms = { downPayment: 5000, interestRate: 9, termMonths: 60 };

describe("mapDealToNoteFields — deal → note correctness", () => {
  it("maps a closed seller-finance deal and the operator's terms to a serviced note", () => {
    const note = mapDealToNoteFields(baseDeal(), TERMS);

    // Sale price prefers acceptedAmount; financed = sale - down.
    expect(note.originalPrincipal).toBe("20000"); // 25000 - 5000
    expect(note.currentBalance).toBe("20000"); // starts equal to principal
    expect(note.downPayment).toBe("5000");
    expect(note.interestRate).toBe("9");
    expect(note.termMonths).toBe(60);
    // Link integrity — the note carries its originating deal.
    expect(note.originatingDealId).toBe(42);
    expect(note.organizationId).toBe(7);
    expect(note.propertyId).toBe(99);
    // Origination always lands pending — runs through the Reg-Z chokepoint.
    expect(note.status).toBe("pending");
  });

  it("computes a positive monthly payment from (principal, rate, term)", () => {
    const note = mapDealToNoteFields(baseDeal(), TERMS);
    expect(Number(note.monthlyPayment)).toBeGreaterThan(0);
    // 20000 over 60mo @ 9% ≈ $415/mo — sanity band, not exact.
    expect(Number(note.monthlyPayment)).toBeGreaterThan(300);
    expect(Number(note.monthlyPayment)).toBeLessThan(600);
  });

  it("derives first payment one month after closing when not overridden", () => {
    const note = mapDealToNoteFields(baseDeal(), TERMS);
    expect(note.startDate.toISOString().slice(0, 10)).toBe("2026-01-15");
    expect(note.firstPaymentDate.toISOString().slice(0, 10)).toBe("2026-02-15");
  });

  it("clamps first-payment day for short months (Jan 31 → Feb 28)", () => {
    const note = mapDealToNoteFields(
      baseDeal({ closingDate: "2026-01-31T00:00:00.000Z" }),
      TERMS,
    );
    expect(note.firstPaymentDate.toISOString().slice(0, 10)).toBe("2026-02-28");
  });

  it("the operator's price, dates and buyer win over the deal's", () => {
    const overrides: CarryWithTerms = {
      salePrice: 30000,
      downPayment: 3000,
      interestRate: 7.5,
      termMonths: 120,
      firstPaymentDate: "2026-03-01",
      borrowerId: 555,
    };
    const note = mapDealToNoteFields(baseDeal(), overrides);
    expect(note.originalPrincipal).toBe("27000"); // 30000 - 3000
    expect(note.downPayment).toBe("3000");
    expect(note.interestRate).toBe("7.5");
    expect(note.termMonths).toBe(120);
    expect(note.firstPaymentDate.toISOString().slice(0, 10)).toBe("2026-03-01");
    expect(note.borrowerId).toBe(555);
  });

  it("falls back to offerAmount when acceptedAmount is null", () => {
    const note = mapDealToNoteFields(
      baseDeal({ acceptedAmount: null }),
      TERMS,
    );
    expect(note.originalPrincipal).toBe("15000"); // 20000 offer - 5000 down
  });

  it("never produces a negative principal when down exceeds sale", () => {
    const note = mapDealToNoteFields(
      baseDeal({ acceptedAmount: "1000" }),
      { ...TERMS, downPayment: 5000 },
    );
    expect(note.originalPrincipal).toBe("0");
    expect(note.currentBalance).toBe("0");
  });

  // 2026-12-28: replaces "uses sensible defaults when the deal has no analysis
  // results", which pinned $0 down, 0% and 120 months written as if agreed.
  it("the operator's own purchase analysis never reaches the buyer's loan", () => {
    // The founder's example: $20,000 sale, $2,000 down, 9%, 120 months.
    const deal = {
      ...baseDeal({ acceptedAmount: "20000" }),
      analysisResults: { downPayment: 5000, interestRate: 0, holdingPeriodMonths: 6 },
    };
    const note = mapDealToNoteFields(deal, { downPayment: 2000, interestRate: 9, termMonths: 120 });
    expect(note).toMatchObject({ originalPrincipal: "18000", downPayment: "2000", interestRate: "9", termMonths: 120, monthlyPayment: "228.02" });
  });

  it("carries the late fee and grace days, and invents neither when they are left out", () => {
    expect(mapDealToNoteFields(baseDeal(), { ...TERMS, lateFee: 25, gracePeriodDays: 15 })).toMatchObject({ lateFee: "25", gracePeriodDays: 15 });
    // null, not undefined: left out of the insert, the column default is 10 days.
    expect(mapDealToNoteFields(baseDeal(), TERMS)).toMatchObject({ lateFee: "0", gracePeriodDays: null });
  });

  it("finances an exact number of cents", () => {
    // 20000.10 - 2000.05 is 18000.049999999996 in floating point.
    expect(mapDealToNoteFields(baseDeal(), { ...TERMS, salePrice: 20000.1, downPayment: 2000.05 }).originalPrincipal).toBe("18000.05");
    expect(mapDealToNoteFields(baseDeal(), { ...TERMS, downPayment: 2000.004, lateFee: 10.129 })).toMatchObject({ downPayment: "2000", lateFee: "10.13" });
  });

  it("defaults start date to now when the deal has no closing date", () => {
    const fixedNow = new Date("2026-06-07T12:00:00.000Z");
    const note = mapDealToNoteFields(
      baseDeal({ closingDate: null }),
      TERMS,
      fixedNow,
    );
    expect(note.startDate.toISOString().slice(0, 10)).toBe("2026-06-07");
    expect(note.firstPaymentDate.toISOString().slice(0, 10)).toBe("2026-07-07");
  });

  it("rounds the monthly payment to cents at 0% (H-DEF-2)", () => {
    // Hybrid walk reproduction: a $40,000 disposition stored monthlyPayment
    // "333.3333333333333" — the zero-rate branch of calculateMonthlyPayment
    // returned the raw quotient. The stored payment is money: it is rounded to
    // cents at write. (2026-12-28: the walk's 0% / 120 months were platform
    // defaults; here the operator types them.)
    const note = mapDealToNoteFields(
      baseDeal({ acceptedAmount: "40000", offerAmount: "40000" }),
      { downPayment: 0, interestRate: 0, termMonths: 120 },
    );
    expect(note.monthlyPayment).toBe("333.33");
  });

  it("leaves borrowerId null when the operator does not name a buyer", () => {
    // The buyer may be left for later; the note drawer sets it.
    const note = mapDealToNoteFields(baseDeal(), TERMS);
    expect(note.borrowerId).toBeNull();
  });
});

// 2026-12-28: missingCarryTerms used to accept the deal's saved purchase
// analysis as the buyer's terms and did not ask for a down payment at all.
describe("missingCarryTerms — H-DEF-2: defaults never written as facts", () => {
  it("flags every loan term the operator did not supply", () => {
    expect(missingCarryTerms({})).toEqual(["downPayment", "interestRate", "termMonths"]);
    expect(missingCarryTerms({ borrowerId: 118, salePrice: 20000 })).toEqual(["downPayment", "interestRate", "termMonths"]);
    expect(missingCarryTerms({ downPayment: 2000, termMonths: 120 })).toEqual(["interestRate"]);
    expect(missingCarryTerms({ interestRate: 9, termMonths: 120 })).toEqual(["downPayment"]);
    expect(missingCarryTerms({ downPayment: 2000, interestRate: 9 })).toEqual(["termMonths"]);
  });

  it("flags nothing when the operator supplies all three", () => {
    expect(missingCarryTerms(TERMS)).toEqual([]);
  });

  it("treats an explicit 0% rate and $0 down as facts, not defaults", () => {
    expect(missingCarryTerms({ downPayment: 0, interestRate: 0, termMonths: 120 })).toEqual([]);
  });

  it("the carry route refuses on missing terms before any note is created", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const src = readFileSync(
      resolve(__dirname, "../../server/routes-notes.ts"),
      "utf8",
    );
    const start = src.indexOf('"/api/notes/from-deal/:dealId"');
    expect(start).toBeGreaterThan(0);
    const body = src.slice(
      start,
      src.indexOf('"/api/notes/from-deal/:dealId"', start + 10),
    );
    const guard = body.indexOf("missingCarryTerms(overrides)");
    const created = body.indexOf("storage.createNote(");
    expect(guard).toBeGreaterThan(-1);
    expect(created).toBeGreaterThan(guard);
  });
});
