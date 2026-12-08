/**
 * The pure half of the Bookings importer: an operator's own channel CSV →
 * stay rows. Every refusal here is a row the server would otherwise have been
 * sent as a guess, so each is pinned with the exact behaviour (left out, with
 * its line, never coerced).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseCsv } from "../../shared/leads/csvImportMapping";
import { buildStayImport, STAY_IMPORT_MAX_ROWS } from "../../shared/rental/stayCsvImport";

const run = (csv: string) => { const { headers, rows } = parseCsv(csv); return buildStayImport(headers, rows); };

/** One row through the importer: the date / amount readers are private, so they are driven the way the panel drives them. */
const one = (checkIn: string, checkOut: string, gross = "") =>
  run(`Check-in,Check-out,Gross\n${checkIn},${checkOut},${gross}`);

describe("date reading", () => {
  it("reads ISO and US month/day/year, nothing else", () => {
    expect(one("2026-11-06", "2026-11-08").rows[0]).toMatchObject({ checkIn: "2026-11-06", checkOut: "2026-11-08" });
    expect(one("2026-11-06T15:00:00Z", "2026-11-08").rows[0].checkIn).toBe("2026-11-06");
    expect(one("11/6/2026", "11/8/2026").rows[0]).toMatchObject({ checkIn: "2026-11-06", checkOut: "2026-11-08" });
    expect(one("1/31/2027", "2/2/2027").rows[0]).toMatchObject({ checkIn: "2027-01-31", checkOut: "2027-02-02" });
  });
  it("refuses calendar-impossible, day-first, two-digit-year and prose dates instead of reinterpreting them", () => {
    for (const bad of ["2026-02-30", "2/30/2026", "31/12/2026", "13/1/2026", "11-06-2026", "11/6/26", "Nov 6, 2026", "", "tomorrow"]) {
      const p = one(bad, "2027-12-31");
      expect(p.rows, bad).toEqual([]);
      expect(p.problems[0].message, bad).toMatch(/check-in date/);
    }
  });
});

describe("amount reading", () => {
  it("blank is not recorded (omitted), never 0 — a recorded 0 is a real value", () => {
    expect("grossBookingCents" in one("2026-11-06", "2026-11-08", "").rows[0]).toBe(false);
    expect("grossBookingCents" in one("2026-11-06", "2026-11-08", "   ").rows[0]).toBe(false);
    expect(one("2026-11-06", "2026-11-08", "0").rows[0].grossBookingCents).toBe(0);
  });
  it("reads dollars with $ and thousands separators into integer cents", () => {
    expect(one("2026-11-06", "2026-11-08", "\"$1,234.56\"").rows[0].grossBookingCents).toBe(123456);
    expect(one("2026-11-06", "2026-11-08", "450").rows[0].grossBookingCents).toBe(45000);
    expect(one("2026-11-06", "2026-11-08", "12.5").rows[0].grossBookingCents).toBe(1250);
  });
  it("refuses negatives and non-numbers (the row is left out, not zeroed)", () => {
    for (const bad of ["-5", "(12.00)", "twelve", "12abc", "1.2.3"]) {
      const p = one("2026-11-06", "2026-11-08", bad);
      expect(p.rows, bad).toEqual([]);
      expect(p.problems[0].message, bad).toMatch(/not a positive dollar amount/);
    }
  });
});

describe("buildStayImport", () => {
  const CSV = [
    "Guest name,Check-in,Check-out,Listing,Gross earnings,Host fee,Cleaning fee,Occupancy taxes,Payout,Confirmation code",
    "Ana Ruiz,2026-10-01,2026-10-04,Cabin,\"$1,050.00\",30.00,95,52.50,1020.00,HM123",
    "Bo Lee,10/10/2026,10/12/2026,,400,,,,,HM124",
    "Cy Dunn,2026-10-20,2026-10-20,Cabin,100,,,,,HM125",
    "Di Fox,someday,2026-10-25,Cabin,100,,,,,HM126",
    "Ed Gil,2026-11-01,2026-11-03,Cabin,-50,,,,,HM127",
  ].join("\n");

  it("maps recognised headers, lists the rest as ignored, and never reads a column it was not told about", () => {
    const p = run(CSV);
    expect(p.missing).toEqual([]);
    expect(p.mapped.map((m) => m.field).sort()).toEqual(["channelFeeCents", "checkIn", "checkOut", "cleaningFeeCents", "grossBookingCents", "guestName", "payoutCents", "taxesCents", "unitLabel"]);
    expect(p.ignoredHeaders).toEqual(["Confirmation code"]);
  });
  it("converts a clean row exactly, and leaves blank amounts out of the payload (unrecorded, not 0)", () => {
    const p = run(CSV);
    expect(p.rows[0]).toEqual({
      guestName: "Ana Ruiz", unitLabel: "Cabin", checkIn: "2026-10-01", checkOut: "2026-10-04",
      grossBookingCents: 105000, channelFeeCents: 3000, cleaningFeeCents: 9500, taxesCents: 5250, payoutCents: 102000,
    });
    expect(p.rows[1]).toEqual({ guestName: "Bo Lee", checkIn: "2026-10-10", checkOut: "2026-10-12", grossBookingCents: 40000 });
    expect("payoutCents" in p.rows[1]).toBe(false);
  });
  it("leaves bad rows OUT with the line they were on, and keeps payload rows traceable to file lines", () => {
    const p = run(CSV);
    expect(p.rows).toHaveLength(2);
    expect(p.sourceLines).toEqual([2, 3]);
    expect(p.problems.map((x) => x.line)).toEqual([4, 5, 6]);
    expect(p.problems[0].message).toMatch(/check-out is not after check-in/);
    expect(p.problems[1].message).toMatch(/check-in date “someday”/);
    expect(p.problems[2].message).toMatch(/“-50” in “Gross earnings” is not a positive dollar amount/);
    expect(p.rows.length + p.problems.length).toBe(5);
  });
  it("a bare 'Amount' column is not mapped to anything (payout on one channel, gross on another)", () => {
    const p = run("Check-in,Check-out,Amount\n2026-10-01,2026-10-03,100");
    expect(p.mapped.map((m) => m.field).sort()).toEqual(["checkIn", "checkOut"]);
    expect(p.ignoredHeaders).toEqual(["Amount"]);
    expect(p.rows[0]).toEqual({ checkIn: "2026-10-01", checkOut: "2026-10-03" });
  });
  it("refuses the whole file when check-in or check-out has no recognisable header", () => {
    const p = run("Guest,Arrival\nAna,2026-10-01");
    expect(p.missing).toEqual(["checkOut"]);
    expect(p.rows).toEqual([]);
  });
  it("one column feeds one field (a duplicate header cannot be read twice)", () => {
    const p = run("Check-in,Check-out,Gross,Gross earnings\n2026-10-01,2026-10-03,100,999");
    expect(p.rows[0].grossBookingCents).toBe(10000);
    expect(p.ignoredHeaders).toEqual(["Gross earnings"]);
  });
  it("the client's per-request cap is the cap the server schema enforces", () => {
    const server = readFileSync(new URL("../../server/routes-rent-ledger.ts", import.meta.url), "utf8");
    const m = server.match(/rows: z\.array\(reservationImportRowSchema\)\.min\(1\)\.max\((\d+)\)/);
    expect(m, "reservationImportSchema rows cap not found").not.toBeNull();
    expect(STAY_IMPORT_MAX_ROWS).toBe(Number(m![1]));
  });
});
