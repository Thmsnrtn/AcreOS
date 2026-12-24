/**
 * The pure rules behind a bought note's paid-through date: part payments add up
 * to a month, and taking a payment back moves the note back by exactly what
 * that payment had moved it (hunt 3, N1 and N2). The same sequences run through
 * the real route in boughtNoteBounceAndPartials.realdb.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  advancePaidThrough,
  carriedInstallment,
  creditInstallment,
  nextPaymentVerdict,
  periodsBetween,
  restoreAfterReversal,
  type AcquiredNoteScheduleFacts,
  type NoteLedgerEntry,
} from "../../server/services/notes/acquiredNoteSchedule";

const MONTH = 81_250;
const facts = (over: Partial<AcquiredNoteScheduleFacts> = {}): AcquiredNoteScheduleFacts => ({
  paymentDueDay: 1,
  firstPaymentDate: "2026-03-01",
  originationDate: "2026-01-15",
  acquisitionDate: "2026-01-20",
  maturityDate: "2036-02-01",
  paidThroughDate: "2026-10-01",
  ...over,
});
/** Principal and interest only, unless a test is about escrow. */
const credit = (carriedCents: number, servicedCents: number, scheduledCents: number | null = MONTH) => {
  const r = creditInstallment({ carried: { cents: carriedCents, escrowCents: 0 }, servicedCents, escrowCents: 0, scheduledCents });
  expect(r.carried.escrowCents).toBe(0);
  return { periods: r.periods, carriedCents: r.carried.cents };
};

let n = 0;
const entry = (over: Partial<NoteLedgerEntry> & { periods?: number; before?: string | null } = {}): NoteLedgerEntry => {
  const { periods, before, ...rest } = over;
  return {
    id: `p${++n}`,
    paymentType: "regular",
    paymentDate: "2026-11-01",
    servicedCents: MONTH,
    escrowCents: 0,
    originalPaymentId: null,
    scheduledCents: MONTH,
    posting: periods === undefined ? null : { periods, paidThroughBefore: before ?? "2026-10-01", closedNote: false },
    ...rest,
  };
};
const takeBack = (entries: NoteLedgerEntry[], reversedId: string, paidThroughDate: string, more: { paidOff?: boolean; start?: string | null } = {}) =>
  restoreAfterReversal({ facts: facts({ paidThroughDate }), noteIsPaidOff: more.paidOff ?? false, entries, reversedId, startPaidThrough: more.start ?? null });

/** Where the note stands after an entry worth `months` is taken back. */
const goBack = (f: AcquiredNoteScheduleFacts, months: number) => {
  const e = entry({ servicedCents: months * MONTH });
  const r = restoreAfterReversal({ facts: f, noteIsPaidOff: false, entries: [e], reversedId: e.id, startPaidThrough: null });
  return r.known ? r.paidThroughDate : "unknown";
};

describe("part payments add up to a month", () => {
  it("the halves make one month, and nothing is left over", () => {
    expect(credit(0, 41_250)).toEqual({ periods: 0, carriedCents: 41_250 });
    expect(credit(41_250, 40_000)).toEqual({ periods: 1, carriedCents: 0 });
  });

  it("an exact payment after a part payment is one month, and the part payment still waits", () => {
    expect(credit(40_000, MONTH)).toEqual({ periods: 1, carriedCents: 40_000 });
    expect(credit(MONTH - 1, MONTH)).toEqual({ periods: 1, carriedCents: MONTH - 1 });
  });

  it("the excess of a full payment is extra principal: rounding up every month never earns a month", () => {
    let carried = 0;
    let periods = 0;
    for (let i = 0; i < 24; i++) {
      const c = credit(carried, 90_000);
      carried = c.carriedCents;
      periods += c.periods;
    }
    expect(periods).toBe(24);
  });

  it("never more months than the money covers, whatever the pieces", () => {
    for (const pieces of [[30_000], [41_250, 40_000], [200_000, 10_000], [1, 162_499], [81_249, 81_251], [60_000, 100_000, 5_000]]) {
      let carried = 0;
      let periods = 0;
      let money = 0;
      for (let i = 0; i < 60; i++) {
        const cents = pieces[i % pieces.length];
        const c = credit(carried, cents);
        expect(c.carriedCents).toBeLessThan(MONTH);
        expect(c.carriedCents).toBeGreaterThanOrEqual(0);
        carried = c.carriedCents;
        periods += c.periods;
        money += cents;
        expect(periods * MONTH).toBeLessThanOrEqual(money);
      }
    }
  });

  // Escrow is held for the county. The separate audit found $700 and then a
  // full $812.50 with $200 of escrow counted as two months.
  describe("escrow never earns a month on top", () => {
    /** [principal + interest, escrow] for each entry; the months each one earned. */
    const months = (pieces: Array<[number, number]>, scheduledCents = MONTH) => {
      let carried = { cents: 0, escrowCents: 0 };
      return pieces.map(([loan, escrowCents]) => {
        const c = creditInstallment({ carried, servicedCents: loan + escrowCents, escrowCents, scheduledCents });
        carried = c.carried;
        return c.periods;
      });
    };

    it("a part payment, then a full payment with escrow: one month, and the part payment still waits", () => {
      expect(months([[70_000, 0], [MONTH, 20_000]])).toEqual([0, 1]);
      expect(months([[70_000, 0], [MONTH, 20_000], [11_250, 0]])).toEqual([0, 1, 1]);
    });

    it("escrow inside the part payment does not either", () => {
      expect(months([[70_000, 10_000], [MONTH + 1_250, 0]])).toEqual([0, 1]);
      expect(months([[70_000, 10_000], [MONTH + 11_250, 0]])).toEqual([0, 2]);
    });

    it("the money left after a completed month is principal and interest only", () => {
      expect(months([[70_000, 0], [20_000, 60_000], [80_000, 0]])).toEqual([0, 1, 1]);
      expect(months([[70_000, 0], [20_000, 60_000], [70_000, 0]])).toEqual([0, 1, 0]);
    });

    it("full payments with any escrow earn what they earn without it", () => {
      for (let part = 1_000; part < MONTH; part += 7_919) {
        for (let escrow = 0; escrow < MONTH; escrow += 9_973) {
          const pays = (e: number): Array<[number, number]> => [[part, 0], [MONTH, e], [MONTH, e], [MONTH - part, 0], [MONTH, e]];
          expect(months(pays(escrow)), `part ${part}, escrow ${escrow}`).toEqual(months(pays(0)));
        }
      }
    });

    it("a note whose scheduled payment includes escrow is still paid by the whole payment, in one piece or two", () => {
      const withEscrow = MONTH + 20_000;
      expect(months([[MONTH, 20_000]], withEscrow)).toEqual([1]);
      expect(months([[40_000, 10_000], [41_250, 10_000]], withEscrow)).toEqual([0, 1]);
      expect(months([[2 * MONTH, 40_000]], withEscrow)).toEqual([2]);
    });
  });

  it("no scheduled amount on file reads as one month, as before", () => {
    expect(credit(0, 5_000, null)).toEqual({ periods: 1, carriedCents: 0 });
  });

  it("the ledger's carried money skips held funds, extra principal, reversals and what they took back", () => {
    const short = entry({ servicedCents: 20_000 });
    const bounced = entry({ servicedCents: 30_000 });
    expect(
      carriedInstallment([
        short,
        entry({ paymentType: "partial", servicedCents: 0 }),
        entry({ paymentType: "extra_principal", servicedCents: 50_000 }),
        bounced,
        entry({ paymentType: "nsf_reversal", servicedCents: -30_000, originalPaymentId: bounced.id }),
      ]),
    ).toEqual({ cents: 20_000, escrowCents: 0 });
  });
});

describe("moving back mirrors moving forward", () => {
  it.each([1, 15, 31])("due day %i, one to fourteen months", (paymentDueDay) => {
    const start = facts({ paymentDueDay, firstPaymentDate: null, paidThroughDate: advancePaidThrough(facts({ paymentDueDay, firstPaymentDate: null, paidThroughDate: null }), 3) });
    for (let k = 1; k <= 14; k++) {
      const after = advancePaidThrough(start, k);
      expect(periodsBetween(start, after)).toBe(k);
      expect(goBack({ ...start, paidThroughDate: after }, k)).toBe(start.paidThroughDate);
    }
  });

  it("the note's first period taken back leaves nothing paid", () => {
    expect(goBack(facts({ paidThroughDate: "2026-03-01" }), 1)).toBeNull();
  });

  it("a stated first due date earlier than anything on file is kept, not blanked into an unknown", () => {
    const unseen = facts({ firstPaymentDate: null, originationDate: "2019-01-10", acquisitionDate: "2026-07-01", paidThroughDate: "2026-07-01" });
    expect(goBack(unseen, 1)).toBe("2026-06-01");
  });

  it("a paid-through that is not a due date: one payment pays the next due date, not the one after", () => {
    const f = facts({ paymentDueDay: 15, firstPaymentDate: "2026-03-15", paidThroughDate: "2026-10-10" });
    expect(nextPaymentVerdict(f, new Date("2026-10-12T00:00:00Z")).date).toBe("2026-10-15");
    expect(advancePaidThrough(f, 1)).toBe("2026-10-15");
  });

  it("the maturity cap: only the months really moved are counted", () => {
    const f = facts({ maturityDate: "2026-12-20", paidThroughDate: "2026-11-01" });
    expect(advancePaidThrough(f, 3)).toBe("2026-12-20");
    expect(periodsBetween(f, "2026-12-20")).toBe(1);
  });
});

describe("taking a payment back", () => {
  it("one month, two months", () => {
    const one = entry({ periods: 1 });
    expect(takeBack([one], one.id, "2026-11-01")).toMatchObject({ known: true, paidThroughDate: "2026-10-01", periodsLost: 1 });
    const two = entry({ periods: 2, servicedCents: 2 * MONTH });
    expect(takeBack([two], two.id, "2026-12-01")).toMatchObject({ paidThroughDate: "2026-10-01", periodsLost: 2 });
  });

  it("a held partial and extra principal move nothing", () => {
    for (const paymentType of ["partial", "extra_principal"]) {
      const e = entry({ periods: 0, paymentType, servicedCents: paymentType === "partial" ? 0 : 90_000 });
      expect(takeBack([e], e.id, "2026-10-01")).toMatchObject({ paidThroughDate: "2026-10-01", periodsLost: 0 });
    }
  });

  it("the top-up of a completed month takes that month back, though another entry completed it", () => {
    const topUp = entry({ periods: 0, servicedCents: 41_250 });
    const applied = entry({ periods: 1, servicedCents: 40_000, paymentType: "unapplied_apply" });
    expect(takeBack([topUp, applied], topUp.id, "2026-11-01")).toMatchObject({ paidThroughDate: "2026-10-01", periodsLost: 1 });
  });

  it("a payment capped at maturity goes back only as far as it moved", () => {
    const e = entry({ periods: 1, before: "2026-11-01", servicedCents: 3 * MONTH });
    expect(
      restoreAfterReversal({ facts: facts({ maturityDate: "2026-12-20", paidThroughDate: "2026-12-20" }), noteIsPaidOff: false, entries: [e], reversedId: e.id, startPaidThrough: null }),
    ).toMatchObject({ paidThroughDate: "2026-11-01" });
  });

  it("an entry from before postings were recorded goes back by the count it had then: alone", () => {
    const half = entry({ servicedCents: 41_250 });
    const rest = entry({ servicedCents: 40_000 });
    expect(takeBack([half, rest], half.id, "2026-10-01")).toMatchObject({ paidThroughDate: "2026-10-01", periodsLost: 0 });
    const full = entry();
    expect(takeBack([full], full.id, "2026-11-01")).toMatchObject({ paidThroughDate: "2026-10-01", periodsLost: 1 });
  });

  it("an old entry whose scheduled payment is not on record is unknown, not guessed", () => {
    const e = entry({ scheduledCents: null });
    expect(takeBack([e], e.id, "2026-11-01")).toEqual({ known: false });
  });

  it("a note with no schedule on file stays without one", () => {
    const e = entry({ periods: 0, before: null });
    expect(
      restoreAfterReversal({ facts: facts({ paidThroughDate: null }), noteIsPaidOff: false, entries: [e], reversedId: e.id, startPaidThrough: null }),
    ).toMatchObject({ known: true, paidThroughDate: null, periodsLost: 0, countedSince: 0 });
  });
});

describe("taking a payoff back", () => {
  const payoff = (paidThroughBefore: string | null) => ({
    ...entry({ paymentType: "payoff", servicedCents: 6_000_000 }),
    posting: { periods: 0, paidThroughBefore, closedNote: true },
  });

  it("goes back to what was recorded before the payoff overwrote it", () => {
    const p = payoff("2026-10-01");
    expect(takeBack([p], p.id, "2036-02-01", { paidOff: true })).toMatchObject({ paidThroughDate: "2026-10-01" });
  });

  it("less an earlier payment that bounced since, plus one made since", () => {
    const nov = entry({ periods: 1 });
    const p = payoff("2026-11-01");
    const rev = entry({ paymentType: "nsf_reversal", servicedCents: -MONTH, originalPaymentId: nov.id, periods: -1 });
    expect(takeBack([nov, p], nov.id, "2036-02-01", { paidOff: true })).toMatchObject({ paidThroughDate: "2026-10-01" });
    expect(takeBack([nov, p, rev], p.id, "2026-10-01")).toMatchObject({ paidThroughDate: "2026-10-01" });
    const again = entry({ periods: 1 });
    expect(takeBack([nov, p, rev, again], p.id, "2026-11-01")).toMatchObject({ paidThroughDate: "2026-11-01" });
  });

  it("an old payoff is rebuilt from the first known paid-through and the ledger", () => {
    const rows = [entry(), entry({ servicedCents: 41_250 }), entry({ servicedCents: 40_000 })];
    const p = entry({ paymentType: "payoff", servicedCents: 6_000_000 });
    expect(takeBack([...rows, p], p.id, "2036-02-01", { paidOff: true, start: "2026-08-01" })).toMatchObject({ paidThroughDate: "2026-10-01" });
    expect(takeBack([entry({ scheduledCents: null }), p], p.id, "2036-02-01", { paidOff: true })).toEqual({ known: false });
  });
});
