/**
 * The pure rules behind the rent roll's second month (hunt 2026-12-21, R1-R3):
 * how a lease is named, what is said once it is past its end, and what may be
 * recorded about a returned deposit.
 */
import { describe, expect, it } from "vitest";

import { evaluateDepositReturn, depositUnaccountedCents, type DepositReturnRecord } from "../../shared/rental/depositReturn";
import { leaseLabel } from "../../shared/rental/leaseLabel";
import { pastEndFact } from "../../shared/rental/leasePastEnd";
import { evaluateLeaseRenewal } from "../../shared/rental/leaseTransitions";

const sam = { firstName: "Sam", lastName: "Ortiz" };
const lee = { firstName: "Lee", lastName: "Chan" };

describe("a lease's name", () => {
  it("is the address, the unit and the tenants", () => {
    expect(leaseLabel({ address: "12 Oak St", city: "Austin", unitLabel: "3B" }, [sam])).toBe("12 Oak St, Austin · unit 3B · Sam Ortiz");
    expect(leaseLabel({ address: "12 Oak St, Austin TX", city: "Austin", unitLabel: "Unit 3B" }, [sam, lee])).toBe("12 Oak St, Austin TX · Unit 3B · Sam Ortiz and Lee Chan");
  });

  it("names joint tenants without running on", () => {
    const names = ["Ann", "Bo", "Cy", "Di"].map((firstName) => ({ firstName }));
    const tenantsOf = (n: number) => leaseLabel({ address: "1 A St" }, names.slice(0, n)).split(" · ")[2];
    expect(tenantsOf(3)).toBe("Ann, Bo and Cy");
    expect(tenantsOf(4)).toBe("Ann, Bo and 2 more");
    expect(leaseLabel({ address: "1 A St" }, [{ isEntity: true, companyName: "Acme LLC" }])).toContain("Acme LLC");
  });

  it("says which piece is missing", () => {
    expect(leaseLabel({ county: "Travis", state: "TX", apn: "01-22", unitLabel: " " }, [])).toBe("No address recorded (Travis, TX APN 01-22) · whole property · no tenant attached");
    expect(leaseLabel({}, [{ firstName: null, lastName: null }])).toBe("No address recorded · whole property · tenant with no name recorded");
  });
});

describe("a lease past its end", () => {
  it("says when it ended and that rent stopped, and never denies rent that is on the ledger", () => {
    expect(pastEndFact({ endDate: "2026-10-31", rentPostedThrough: "2026-10-01" })).toBe(
      "This lease ended 2026-10-31 and is still marked active. No rent has been posted for any month after that.",
    );
    const later = pastEndFact({ endDate: "2026-10-31", rentPostedThrough: "2026-12-01" });
    expect(later).not.toContain("No rent has been posted");
    expect(later).toContain("through 2026-12");
  });

  it("renews month to month from the day after the old end, across a short month", () => {
    const renew = (endDate: string, newEndDate: string | null) =>
      evaluateLeaseRenewal({ status: "active", startDate: "2026-01-01", endDate, newStartDate: null, newEndDate, today: "2027-04-10" });
    expect(renew("2027-02-28", null)).toEqual({ ok: true, newStart: "2027-03-01", currentEndDate: "2027-02-28", firstChargedMonth: "2027-03-01" });
    expect(renew("2027-01-30", null)).toEqual({ ok: true, newStart: "2027-01-31", currentEndDate: "2027-01-30", firstChargedMonth: "2027-02-01" });
    expect(renew("2027-02-28", "2027-02-01")).toMatchObject({ ok: false, code: "RENEWAL_END_NOT_AFTER_START" });
  });
});

describe("recording a returned deposit", () => {
  const none: DepositReturnRecord = { returned: null, statement: null, kept: [] };
  const judge = (record: Partial<DepositReturnRecord>, over = {}) =>
    evaluateDepositReturn({ record: { ...none, ...record }, depositCents: 150_000, moveOutDate: "2027-02-28", today: "2027-03-17", ...over });
  const back = (on: string, amountCents = 150_000) => ({ returned: { on, amountCents } });

  it("takes the move-out day through today, and the whole deposit", () => {
    expect(judge(back("2027-02-28"))).toEqual({ ok: true });
    expect(judge({ ...back("2027-03-17", 100_000), kept: [{ description: "Carpet", amountCents: 50_000 }] })).toEqual({ ok: true });
    expect(judge({ statement: { on: "2027-03-01", method: "mail" } })).toEqual({ ok: true });
    expect(judge({}), "all blank takes a mistaken record back").toEqual({ ok: true });
  });

  it("refuses what cannot have happened", () => {
    expect(judge(back("2027-02-27"))).toMatchObject({ code: "DEPOSIT_DATE_BEFORE_MOVE_OUT" });
    expect(judge(back("2027-03-18"))).toMatchObject({ code: "DEPOSIT_DATE_IN_FUTURE" });
    expect(judge({ statement: { on: "2027-03-18", method: null } })).toMatchObject({ code: "DEPOSIT_DATE_IN_FUTURE" });
    expect(judge(back("2027-03-01", 150_001))).toMatchObject({ code: "DEPOSIT_MORE_THAN_HELD" });
    expect(judge({ ...back("2027-03-01"), kept: [{ description: "Carpet", amountCents: 1 }] })).toMatchObject({ code: "DEPOSIT_MORE_THAN_HELD" });
    expect(judge({ kept: [{ description: "Carpet", amountCents: 1 }] })).toMatchObject({ code: "DEPOSIT_DATE_MISSING" });
    expect(judge(back("2027-03-01"), { moveOutDate: null })).toMatchObject({ code: "DEPOSIT_TENANCY_NOT_OVER" });
    expect(judge(back("2027-03-01", 1), { depositCents: 0 })).toMatchObject({ code: "DEPOSIT_NONE_RECORDED" });
  });

  it("an itemized statement can come to more than the deposit when nothing went back", () => {
    const damage = { statement: { on: "2027-03-01", method: "mail" as const }, kept: [{ description: "Flooring", amountCents: 200_000 }] };
    expect(judge(damage)).toEqual({ ok: true });
    expect(depositUnaccountedCents(150_000, { ...none, ...damage })).toBe(0);
    expect(judge({ ...damage, ...back("2027-03-01", 1) })).toMatchObject({ code: "DEPOSIT_MORE_THAN_HELD" });
  });

  it("counts what is still unexplained", () => {
    expect(depositUnaccountedCents(150_000, { ...none, ...back("2027-03-01", 100_000), kept: [{ description: "x", amountCents: 20_000 }] })).toBe(30_000);
  });
});
