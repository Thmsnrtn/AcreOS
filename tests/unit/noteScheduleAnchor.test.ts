/**
 * A note's payment schedule falls on the dates the borrower agreed to.
 *
 * LWALK-OBS-1 (docs/evidence/2026-11-26/land-journey-walk.md): the Land carry
 * stored `firstPaymentDate` 2026-12-19 on note 71, and `nextPaymentDate` and
 * every posting followed it. But the generated `amortization_schedule` ran
 * on a start-date cadence (2026-12-26, 2027-01-26, …), seven days off.
 *
 * The rule now lives in one place (`scheduledDueDate`). Both schedule writers
 * go through `calculateAmortizationSchedule`: createNote, and the finance
 * regenerate route. The population test below fails when a new file starts
 * building or persisting schedule rows, so that file has to be reviewed
 * against the same rule.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { scheduledDueDate } from "../../server/services/notes/scheduleAnchor";
import { calculateAmortizationSchedule } from "../../server/storage/noteRepo";
import { stripComments } from "../helpers/stripComments";

const day = (d: Date | string) => (typeof d === "string" ? d : d.toISOString()).slice(0, 10);

describe("scheduledDueDate", () => {
  it("anchors payment 1 on the first payment date and steps monthly from it", () => {
    const anchor = { startDate: new Date("2026-11-26"), firstPaymentDate: new Date("2026-12-19") };
    expect(day(scheduledDueDate(anchor, 1))).toBe("2026-12-19");
    expect(day(scheduledDueDate(anchor, 2))).toBe("2027-01-19");
    expect(day(scheduledDueDate(anchor, 12))).toBe("2027-11-19");
  });

  it("falls back to the start-date cadence only when no first payment date is recorded", () => {
    const anchor = { startDate: new Date("2026-11-26"), firstPaymentDate: null };
    expect(day(scheduledDueDate(anchor, 1))).toBe("2026-12-26");
    expect(day(scheduledDueDate(anchor, 2))).toBe("2027-01-26");
  });

  it("treats an invalid first payment date as absent rather than producing NaN dates", () => {
    const anchor = { startDate: new Date("2026-11-26"), firstPaymentDate: new Date("not a date") };
    expect(day(scheduledDueDate(anchor, 1))).toBe("2026-12-26");
  });

  it("clamps a month-end anchor instead of rolling into the next month", () => {
    const anchor = { startDate: new Date("2026-12-15"), firstPaymentDate: new Date("2027-01-31") };
    expect(day(scheduledDueDate(anchor, 2))).toBe("2027-02-28");
    expect(day(scheduledDueDate(anchor, 3))).toBe("2027-03-31");
  });
});

describe("calculateAmortizationSchedule: the note 71 reproduction", () => {
  // Note 71's shape: carry on 2026-11-26, first payment 2026-12-19.
  const rows = calculateAmortizationSchedule(50_000, 9, 60, 1037.92, new Date("2026-11-26"), new Date("2026-12-19"));

  it("puts row 1 on the borrower's first payment date, not a month after the start", () => {
    expect(rows).not.toBeNull();
    expect(day(rows![0]!.dueDate)).toBe("2026-12-19");
    expect(day(rows![1]!.dueDate)).toBe("2027-01-19");
  });

  it("keeps every row on the anchor day", () => {
    for (const r of rows!) expect(day(r.dueDate).slice(8, 10)).toBe("19");
  });

  it("changes only the dates: amounts match the no-anchor schedule row for row", () => {
    const unanchored = calculateAmortizationSchedule(50_000, 9, 60, 1037.92, new Date("2026-11-26"));
    expect(rows!.map(({ dueDate: _d, ...rest }) => rest)).toEqual(unanchored!.map(({ dueDate: _d, ...rest }) => rest));
  });
});

// ── Population: every file that builds or persists schedule rows ──────────
function serverFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) serverFiles(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) out.push(p);
  }
  return out;
}
const ROOT = join(__dirname, "../..");
const FILES = serverFiles(join(ROOT, "server")).map((p) => ({
  rel: relative(ROOT, p).split("\\").join("/"),
  code: stripComments(readFileSync(p, "utf8")),
}));

/** Files whose code builds a dated schedule row: `paymentNumber:` and `dueDate:` within one object. */
const ROW_BUILDERS = new Set([
  "server/storage/noteRepo.ts", // calculateAmortizationSchedule, anchored via scheduledDueDate
  "server/services/financialOSService.ts", // generateAmortizationSchedule, already anchored on firstPaymentDate
  "server/routes-notes.ts", // computeAmortization: acquired-note projection on a paymentDueDay, never persisted to notes
]);
/** Files that write a note's `amortizationSchedule`. */
const SCHEDULE_WRITERS = new Set([
  "server/storage/noteRepo.ts", // createNote
  "server/routes-finance.ts", // POST /api/notes/:id/schedule/generate, via calculateAmortizationSchedule
  "server/services/borrower/portalPaymentPosting.ts", // marks existing rows paid; builds no dates
]);

describe("schedule population", () => {
  it("reads a real population (vacuity floor)", () => {
    expect(FILES.length).toBeGreaterThan(1000);
  });

  it("only the known files build dated schedule rows", () => {
    const found = FILES.filter((f) => /paymentNumber\s*:\s*[^,}]+,[\s\S]{0,200}?dueDate\s*:/.test(f.code) || /dueDate\s*:[^,}]+,[\s\S]{0,200}?paymentNumber\s*:/.test(f.code))
      .map((f) => f.rel)
      .filter((rel) => !rel.endsWith("scheduleAnchor.ts"));
    expect(new Set(found)).toEqual(ROW_BUILDERS);
  });

  it("only the known files persist a note's amortizationSchedule", () => {
    const found = FILES.filter((f) => /\bamortizationSchedule\s*:/.test(f.code)).map((f) => f.rel);
    // shared/ holds the column type; server/ code is the population.
    expect(new Set(found)).toEqual(SCHEDULE_WRITERS);
  });

  it("the regenerate route builds through the anchored builder, not its own loop", () => {
    const finance = FILES.find((f) => f.rel === "server/routes-finance.ts")!;
    expect(finance.code).toMatch(/calculateAmortizationSchedule\(/);
    expect(finance.code).not.toMatch(/paymentNumber\s*:/);
  });

  it("the createNote builder passes the note's first payment date", () => {
    const repo = FILES.find((f) => f.rel === "server/storage/noteRepo.ts")!;
    expect(repo.code).toMatch(/calculateAmortizationSchedule\([\s\S]{0,300}?noteData\.firstPaymentDate/);
    expect(repo.code).toMatch(/scheduledDueDate\(\{\s*startDate,\s*firstPaymentDate\s*\},\s*i\)/);
  });
});
