/**
 * Which months a sold property's lease is still charged (founder decision
 * 2026-12-30), and what the landlord is told. The job and the routes are in
 * rentStopsWhenSold.realdb.test.ts.
 */
import { describe, expect, it } from "vitest";
import { soldPropertyFact } from "../../shared/rental/leasePastEnd";
import { earlierStartNotice, planRentCharges, propertySaleOf, type LeaseScheduleInput, type PropertySale } from "../../shared/rental/rentSchedule";

const lease = (propertySale: PropertySale | null): LeaseScheduleInput => ({
  startDate: "2027-01-01", endDate: null, monthlyRentCents: 100_000, rentDueDayOfMonth: 5, propertySale,
});
const plan = (sale: PropertySale | null, existingMonths: string[] = []) =>
  planRentCharges({ lease: lease(sale), existingMonths, throughDate: "2027-04-30" }).create.map((c) => c.chargedForMonth);

describe("months charged on a sold property", () => {
  it.each([
    [null, ["2027-01-01", "2027-02-01", "2027-03-01", "2027-04-01"]],
    ["2027-02-01", ["2027-01-01", "2027-02-01"]],
    // The rent month starts on the 1st, whatever day the rent is due.
    ["2027-02-03", ["2027-01-01", "2027-02-01"]],
    ["2027-01-31", ["2027-01-01"]],
    ["2026-12-31", []],
  ])("sold on %s", (soldOn, months) => {
    expect(plan(soldOn === null ? null : { soldOn })).toEqual(months);
  });

  it("sold with no date: none. With the date later, the gap is filled", () => {
    expect(plan({ soldOn: null })).toEqual([]);
    expect(plan({ soldOn: "2027-03-10" }, ["2027-01-01"])).toEqual(["2027-02-01", "2027-03-01"]);
  });

  it("the whole month is charged, never a part of it", () => {
    const [, sold] = planRentCharges({ lease: lease({ soldOn: "2027-02-10" }), existingMonths: [], throughDate: "2027-04-30" }).create;
    expect(sold.amountCents).toBe(100_000);
  });

  it("only the sold status counts, read as the day it was recorded for", () => {
    const soldDate = new Date("2027-02-01T00:00:00Z");
    expect(propertySaleOf({ status: "sold", soldDate }, "America/Los_Angeles")).toEqual({ soldOn: "2027-02-01" });
    expect(propertySaleOf({ status: "sold", soldDate: null }, "UTC")).toEqual({ soldOn: null });
    expect(propertySaleOf({ status: "owned", soldDate }, "UTC")).toBeNull();
    expect(propertySaleOf(null, "UTC")).toBeNull();
  });

  it("a lease withheld from its first posted month is not said to be posting from there", () => {
    const notice = (propertySale: PropertySale | null) =>
      earlierStartNotice({ lease: { ...lease(propertySale), startDate: "2026-06-01" }, existingMonths: [], trackedFromMonth: "2027-01-01", running: true });
    expect(notice(null)).not.toBeNull();
    expect(notice({ soldOn: "2026-12-15" })).toBeNull();
    expect(notice({ soldOn: "2027-01-15" })).not.toBeNull();
  });
});

it("the landlord is told the date, that rent stopped, what is still owed and to end the lease", () => {
  const dated = soldPropertyFact({ soldOn: "2027-02-10" });
  for (const words of ["sold on 2027-02-10", "new rent charges have stopped", "still owed and can still be paid", "End the lease"]) expect(dated).toContain(words);
  expect(soldPropertyFact({ soldOn: null })).toContain("Add the sold date");
});
