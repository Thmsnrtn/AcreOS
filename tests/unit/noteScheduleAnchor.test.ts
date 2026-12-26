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
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { scheduledDueDate } from "../../server/services/notes/scheduleAnchor";
import { calculateAmortizationSchedule } from "../../server/storage/noteRepo";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The population pins walk every server file; under the coverage run that does
// not fit the suite's 30s default, and a killed gate reports nothing.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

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
  // Note 71's actual terms (Land walk 2026-11-26): $53,100 at 9.5% over 120
  // months, $687.10 a month, carried 2026-11-26, first payment 2026-12-19.
  const NOTE_71 = { principal: 53_100, rate: 9.5, term: 120, payment: 687.1 };
  const START = new Date("2026-11-26");
  const FIRST = new Date("2026-12-19");
  const rows = calculateAmortizationSchedule(NOTE_71.principal, NOTE_71.rate, NOTE_71.term, NOTE_71.payment, START, FIRST);

  it("puts row 1 on the borrower's first payment date, not a month after the start", () => {
    expect(rows).not.toBeNull();
    expect(rows).toHaveLength(120);
    expect(day(rows![0]!.dueDate)).toBe("2026-12-19");
    expect(day(rows![1]!.dueDate)).toBe("2027-01-19");
  });

  it("row 1's split matches the walk's database-verified figures", () => {
    expect(rows![0]!.principal).toBeCloseTo(266.72, 2);
    expect(rows![0]!.interest).toBeCloseTo(420.38, 2);
  });

  it("keeps every row on the anchor day", () => {
    for (const r of rows!) expect(day(r.dueDate).slice(8, 10)).toBe("19");
  });

  it("changes only the dates: amounts match the no-anchor schedule row for row", () => {
    const unanchored = calculateAmortizationSchedule(NOTE_71.principal, NOTE_71.rate, NOTE_71.term, NOTE_71.payment, START);
    expect(rows!.map(({ dueDate: _d, ...rest }) => rest)).toEqual(unanchored!.map(({ dueDate: _d, ...rest }) => rest));
  });
});

describe("maturity is the last scheduled payment", () => {
  it("note 71: maturity is payment 120's date; start + term would sit 7 days after it", () => {
    const anchor = { startDate: new Date("2026-11-26"), firstPaymentDate: new Date("2026-12-19") };
    const rows = calculateAmortizationSchedule(53_100, 9.5, 120, 687.1, anchor.startDate, anchor.firstPaymentDate)!;
    const maturity = scheduledDueDate(anchor, 120);
    expect(day(maturity)).toBe(day(rows[rows.length - 1]!.dueDate));
    expect(day(maturity)).toBe("2036-11-19");
    // The old rule, start + term, read from the no-anchor cadence (which IS
    // start + n months), lands on 2036-11-26 — after the last payment here,
    // and before it whenever the first payment is more than a month out.
    expect(day(scheduledDueDate({ startDate: anchor.startDate, firstPaymentDate: null }, 120))).toBe("2036-11-26");
  });

  it("a first payment two months out: start + term would fall before the last payment", () => {
    const anchor = { startDate: new Date("2026-05-10"), firstPaymentDate: new Date("2026-07-19") };
    const last = scheduledDueDate(anchor, 24);
    const startPlusTerm = scheduledDueDate({ startDate: anchor.startDate, firstPaymentDate: null }, 24);
    expect(day(last)).toBe("2028-06-19");
    expect(startPlusTerm.getTime()).toBeLessThan(last.getTime());
  });

  it("with no first payment date it is start + term, as before", () => {
    const anchor = { startDate: new Date("2026-05-10"), firstPaymentDate: null };
    const rows = calculateAmortizationSchedule(24_000, 9.5, 24, 1102.5, anchor.startDate)!;
    expect(day(scheduledDueDate(anchor, 24))).toBe(day(rows[rows.length - 1]!.dueDate));
    expect(day(scheduledDueDate(anchor, 24))).toBe("2028-05-10");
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

/**
 * (2026-12-21) The borrower portal's allowlist names each schedule field it
 * sends. It copies stored rows out; it neither dates one nor saves one.
 */
const SCHEDULE_COPIES = new Set(["server/services/borrower/portalView.ts"]);

describe("schedule population", () => {
  it("a file that only copies stored rows out dates none and saves none", () => {
    for (const rel of SCHEDULE_COPIES) {
      const code = FILES.find((f) => f.rel === rel)!.code;
      expect(code, rel).toMatch(/amortizationSchedule:\s*\(note\.amortizationSchedule/);
      expect([...code.matchAll(/\bdueDate\s*:\s*([^,]+),/g)].map((m) => m[1]), rel).toEqual(["row.dueDate"]);
      expect(code, rel).not.toMatch(/\.(insert|update)\(|updateNote|createNote/);
    }
  });

  it("reads a real population (vacuity floor)", () => {
    expect(FILES.length).toBeGreaterThan(1000);
  });

  it("only the known files build dated schedule rows", () => {
    const found = FILES.filter((f) => /paymentNumber\s*:\s*[^,}]+,[\s\S]{0,200}?dueDate\s*:/.test(f.code) || /dueDate\s*:[^,}]+,[\s\S]{0,200}?paymentNumber\s*:/.test(f.code))
      .map((f) => f.rel)
      .filter((rel) => !rel.endsWith("scheduleAnchor.ts") && !SCHEDULE_COPIES.has(rel));
    expect(new Set(found)).toEqual(ROW_BUILDERS);
  });

  it("only the known files persist a note's amortizationSchedule", () => {
    const found = FILES.filter((f) => /\bamortizationSchedule\s*:/.test(f.code) && !SCHEDULE_COPIES.has(f.rel)).map((f) => f.rel);
    // shared/ holds the column type; server/ code is the population.
    expect(new Set(found)).toEqual(SCHEDULE_WRITERS);
  });

  it("the regenerate route builds through the anchored builder, not its own loop", () => {
    const finance = FILES.find((f) => f.rel === "server/routes-finance.ts")!;
    expect(finance.code).toMatch(/calculateAmortizationSchedule\(/);
    expect(finance.code).not.toMatch(/paymentNumber\s*:/);
  });

  it("no server file derives maturity as start + term", () => {
    // The shape this fix removed: addMonths(<start>, <termMonths>). Maturity
    // comes from scheduledDueDate(anchor, termMonths) instead.
    const found = FILES.filter((f) => /addMonths\([^;]{0,120}?start[^;]{0,120}?,\s*[^;]{0,60}?termMonths\s*\)/i.test(f.code)).map((f) => f.rel);
    expect(found).toEqual([]);
  });

  it("createNote and the regenerate route set maturity from the anchored rule", () => {
    const repo = FILES.find((f) => f.rel === "server/storage/noteRepo.ts")!;
    expect(repo.code).toMatch(/const maturityDate = scheduledDueDate\([\s\S]{0,300}?noteData\.firstPaymentDate[\s\S]{0,120}?noteData\.termMonths\s*,?\s*\)/);
    const finance = FILES.find((f) => f.rel === "server/routes-finance.ts")!;
    expect(finance.code).toMatch(/const maturityDate = scheduledDueDate\(\{\s*startDate,\s*firstPaymentDate\s*\},\s*termMonths\)/);
    expect(finance.code).toMatch(/updateNote\(noteId,\s*\{\s*amortizationSchedule:\s*schedule,\s*maturityDate\s*\}/);
  });

  it("the createNote builder passes the note's first payment date", () => {
    const repo = FILES.find((f) => f.rel === "server/storage/noteRepo.ts")!;
    expect(repo.code).toMatch(/calculateAmortizationSchedule\([\s\S]{0,300}?noteData\.firstPaymentDate/);
    expect(repo.code).toMatch(/scheduledDueDate\(\{\s*startDate,\s*firstPaymentDate\s*\},\s*i\)/);
  });
});
