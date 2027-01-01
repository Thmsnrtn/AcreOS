/**
 * The one budget rule and the one count of days held (hunt 11, findings 2
 * and 4). Projects read $0 or a typed figure while their line items said
 * $60,000, and a project closed in March was still adding holding cost.
 */
import { describe, expect, it } from "vitest";

import { rehabBudget } from "@shared/rehab/budget";
import { holdingClock, type HoldingClockInput } from "@shared/rehab/holdingClock";

describe("rehabBudget", () => {
  it.each([
    ["priced lines win over a typed total", 6_000_000, 4_500_000, { cents: 6_000_000, source: "lines" }],
    ["priced lines with nothing typed", 6_000_000, null, { cents: 6_000_000, source: "lines" }],
    ["lines with no price leave the typed total", 0, 4_500_000, { cents: 4_500_000, source: "typed" }],
    ["no lines at all", undefined, 4_500_000, { cents: 4_500_000, source: "typed" }],
    ["a typed 0 is an answer", 0, 0, { cents: 0, source: "typed" }],
    ["neither is no budget, not $0", undefined, null, { cents: null, source: null }],
  ])("%s", (_name, lines, typed, want) => {
    expect(rehabBudget(lines, typed)).toEqual(want);
  });
});

const base: HoldingClockInput = {
  status: "framing", startedAt: "2026-03-01", realizedClosingDate: null, closedAt: null, transitions: [],
  monthlyCents: 300_000, today: "2026-12-26", timeZone: "America/Los_Angeles",
};
const moved = (transitionedAt: string, toStatus = "closed", fromStatus: string | null = "listed") => ({ fromStatus, toStatus, transitionedAt });

describe("holdingClock", () => {
  it("runs to today while the project is going", () => {
    expect(holdingClock(base)).toEqual({ daysOnSite: 300, accruedCents: 3_000_000, endedOn: null, notCounted: null });
  });
  it("stops at the recorded closing, over the day it was moved to closed", () => {
    const r = holdingClock({ ...base, status: "closed", realizedClosingDate: "2026-06-09", transitions: [moved("2026-06-20T12:00:00Z")] });
    expect(r).toEqual({ daysOnSite: 100, accruedCents: 1_000_000, endedOn: "2026-06-09", notCounted: null });
  });
  it("stops at the move to closed, on the account's own day", () => {
    // 03:00 UTC on June 10 is still June 9 in Los Angeles.
    const r = holdingClock({ ...base, status: "closed", transitions: [moved("2026-04-01T12:00:00Z"), moved("2026-06-10T03:00:00Z")] });
    expect(r).toMatchObject({ daysOnSite: 100, endedOn: "2026-06-09" });
  });
  it("a reopened project runs again", () => {
    expect(holdingClock({ ...base, transitions: [moved("2026-06-10T03:00:00Z")] })).toMatchObject({ daysOnSite: 300, endedOn: null });
  });
  it("closed with no recorded end has no count, rather than one that runs to today", () => {
    // A project entered as already closed: its first row says when it was typed in, not when it closed.
    const r = holdingClock({ ...base, status: "closed", transitions: [moved("2026-06-10T03:00:00Z", "closed", null)] });
    expect(r).toEqual({ daysOnSite: null, accruedCents: null, endedOn: null, notCounted: "no_end" });
  });
  it("no start, a start after the end, and a start still to come", () => {
    expect(holdingClock({ ...base, startedAt: null })).toMatchObject({ daysOnSite: null, notCounted: "no_start" });
    expect(holdingClock({ ...base, status: "closed", realizedClosingDate: "2026-02-01" })).toMatchObject({ daysOnSite: null, notCounted: "start_after_end" });
    expect(holdingClock({ ...base, startedAt: "2027-01-05" })).toMatchObject({ daysOnSite: 0, accruedCents: 0, notCounted: null });
  });
  it("no monthly cost is no holding cost, and $0 a month is $0", () => {
    expect(holdingClock({ ...base, monthlyCents: null }).accruedCents).toBeNull();
    expect(holdingClock({ ...base, monthlyCents: 0 }).accruedCents).toBe(0);
  });
});
