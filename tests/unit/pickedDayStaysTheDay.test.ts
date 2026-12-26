/**
 * A day the customer picks is the same day wherever the server judges it.
 *
 * Picked days are stored at UTC midnight. The Today queue compared them with
 * the server's own midnight and printed them in the server's zone, so in the
 * US evening a task due today read as overdue, and its due date a day early.
 */
import { afterAll, describe, expect, it, vi } from "vitest";

const ORIGINAL_TZ = vi.hoisted(() => {
  const original = process.env.TZ;
  process.env.TZ = "America/Chicago";
  return original;
});
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

import { calendarDayIn, parseCalendarDate } from "@shared/dates/calendar";
import { readDealAmount } from "@shared/lifecycle/dealAmount";
import { bulkStageDetailsSchema } from "@shared/lifecycle/dealStageDetails";
import { taskDueLabel, taskDueState } from "../../server/routes-today";

const DAY = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

describe("today on the customer's calendar", () => {
  // 10:30 pm on November 3 in Chicago; already November 4 in UTC.
  const evening = new Date("2026-11-04T04:30:00.000Z");

  it("is the day their clock shows, not the server's", () => {
    expect(calendarDayIn(evening, "America/Chicago")).toEqual(DAY("2026-11-03"));
    expect(calendarDayIn(evening, "UTC")).toEqual(DAY("2026-11-04"));
    expect(calendarDayIn(evening, "Asia/Tokyo")).toEqual(DAY("2026-11-04"));
  });

  it("an unknown time zone is read as UTC rather than failing", () => {
    for (const zone of [null, undefined, "", "Mars/Base"]) expect(calendarDayIn(evening, zone)).toEqual(DAY("2026-11-04"));
  });

  it("a task due that day is due today all evening, overdue only the next day", () => {
    const today = calendarDayIn(evening, "America/Chicago");
    const due = parseCalendarDate("2026-11-03")!;
    expect(taskDueState(due, today)).toBe("today");
    expect(taskDueState(parseCalendarDate("2026-11-02")!, today)).toBe("overdue");
    expect(taskDueState(parseCalendarDate("2026-11-04")!, today)).toBe("later");
    expect(taskDueState(due, DAY("2026-11-04"))).toBe("overdue");
  });

  it("the due date is printed as the day that was picked", () => {
    expect(taskDueLabel(parseCalendarDate("2026-11-03")!)).toBe("Nov 3");
  });
});

describe("an amount as it is typed", () => {
  it("reads dollars, commas and cents", () => {
    expect(readDealAmount("$12,500.50")).toEqual({ ok: true, value: "12500.50" });
    expect(readDealAmount(" 9000 ")).toEqual({ ok: true, value: "9000.00" });
  });

  it("a blank is no price, never $0, and $0 is refused as a price but not as a cost", () => {
    expect(readDealAmount("  ")).toEqual({ ok: true, value: null });
    expect(readDealAmount("0").ok).toBe(false);
    expect(readDealAmount("0", { allowZero: true })).toEqual({ ok: true, value: "0.00" });
  });

  it.each(["ten", "-5", "1.234", "1e9", "99999999999999"])("refuses %s", (typed) => {
    expect(readDealAmount(typed).ok).toBe(false);
  });
});

describe("the bulk move's details", () => {
  it("a closing date arrives as the stored day", () => {
    expect(bulkStageDetailsSchema.parse({ details: [{ id: 1, acceptedAmount: "5", closingDate: "2026-11-03" }] }).details[0].closingDate).toEqual(DAY("2026-11-03"));
  });
  it("a day that does not exist is refused", () => {
    expect(bulkStageDetailsSchema.safeParse({ details: [{ id: 1, closingDate: "2026-02-30" }] }).success).toBe(false);
  });
});
