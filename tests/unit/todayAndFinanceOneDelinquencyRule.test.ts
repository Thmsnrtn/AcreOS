/**
 * Founder ruling 2026-12-20, item 5 — one definition of a delinquent note.
 * `classifyNote` (shared/notes/noteBook.ts) WINS everywhere: Today's note
 * widgets (`dashboardNoteFigures`, served by GET /api/notes/book-summary) read
 * the same classification Finance's tiles read (`summarizeNoteBook`, served by
 * GET /api/notes/finance-figures).
 *
 * Before the ruling Today had its own rule — an "active"-only population (a
 * note stored as "delinquent" vanished from every Today figure) and "late"
 * meaning a non-"current" ladder status OR its own day arithmetic — so one
 * book gave two late counts, depending on which door you opened.
 *
 * Behavioural first: over a full matrix of stored status x due date x ladder
 * status, Today's figures equal Finance's, note by note and book-wide, and the
 * two cases where the old rules split are pinned by name. Then a source check
 * (comments stripped) that the module and both routes adopt the rule — defence
 * in depth; the real-database tests (noteWidgetsReadTheWholeBook,
 * financeFiguresReadTheWholeBook) prove the routes' populations.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardNoteFigures, type DashboardNoteInput } from "../../shared/notes/dashboardNoteFigures";
import { classifyNote, summarizeNoteBook } from "../../shared/notes/noteBook";
import { stripComments } from "../helpers/stripComments";

const AS_OF = new Date("2026-12-20T15:00:00Z");

/** A stored row may still carry the ladder column; the rule must ignore it. */
type Row = DashboardNoteInput & { delinquencyStatus?: string | null };

const STATUSES: Array<string | null> = ["active", "delinquent", "paid_off", "defaulted", "pending", "sold", null];
const DUE_DATES: Array<[string, string | Date | null]> = [
  ["past", "2026-12-10"],
  ["yesterday", "2026-12-19"],
  ["today", "2026-12-20"],
  ["future", "2026-12-30"],
  ["null", null],
  ["unparseable", "not-a-date"],
  ["impossible day", "2026-02-30"],
  ["Date object, 3 days past", new Date("2026-12-17T08:00:00Z")],
  ["Date object, future", new Date("2027-01-05T08:00:00Z")],
];
const LADDERS: Array<string | null | undefined> = [undefined, null, "current", "early_delinquent", "30_days", "60_days", "90_plus"];

function matrix(): Array<{ label: string; row: Row }> {
  const out: Array<{ label: string; row: Row }> = [];
  let i = 0;
  for (const status of STATUSES) {
    for (const [dueLabel, nextPaymentDate] of DUE_DATES) {
      for (const delinquencyStatus of LADDERS) {
        i += 1;
        out.push({
          label: `status=${status} due=${dueLabel} ladder=${delinquencyStatus}`,
          row: {
            status,
            nextPaymentDate,
            delinquencyStatus,
            currentBalance: String(1000 + i),
            monthlyPayment: String(10 + (i % 7)),
            originalPrincipal: String(2000 + i),
            interestRate: String(i % 11),
            termMonths: i % 5 === 0 ? null : 12 * (i % 30),
            serviceFee: String(i % 3),
            taxEscrowEnabled: i % 4 === 0,
          },
        });
      }
    }
  }
  return out;
}

const MATRIX = matrix();

describe("Today's note figures are Finance's classification (ruling 2026-12-20 #5)", () => {
  it("the matrix exercises every branch of the rule (vacuity guard)", () => {
    const standings = MATRIX.map(({ row }) => classifyNote(row, AS_OF).standing);
    for (const s of ["performing", "late", "unknown", "excluded"] as const) {
      expect(standings.filter((x) => x === s).length, s).toBeGreaterThan(0);
    }
    // The two shapes where the old Today rule and Finance's rule split are present.
    expect(MATRIX.some(({ row }) => row.status === "delinquent" && row.nextPaymentDate === "2026-12-30")).toBe(true);
    expect(MATRIX.some(({ row }) => row.status === "active" && row.delinquencyStatus === "30_days" && row.nextPaymentDate === "2026-12-30")).toBe(true);
  });

  it("note by note: Today counts a note open and late exactly when classifyNote does", () => {
    for (const { label, row } of MATRIX) {
      const { standing } = classifyNote(row, AS_OF);
      const f = dashboardNoteFigures([row], AS_OF);
      expect(f.activeCount, label).toBe(standing === "excluded" ? 0 : 1);
      expect(f.delinquentCount, label).toBe(standing === "late" ? 1 : 0);
      expect(f.outstanding, label).toBe(standing === "excluded" ? 0 : Number(row.currentBalance));
    }
  });

  it("book-wide: delinquentCount = lateCount, activeCount = openCount, outstanding = openBalance", () => {
    const rows = MATRIX.map((m) => m.row);
    const today = dashboardNoteFigures(rows, AS_OF);
    const finance = summarizeNoteBook(rows, AS_OF);
    expect(finance.lateCount).toBeGreaterThan(0);
    expect(today.delinquentCount).toBe(finance.lateCount);
    expect(today.activeCount).toBe(finance.openCount);
    expect(today.outstanding).toBe(finance.openBalance);
  });

  it("randomised books agree too", () => {
    let seed = 20261220;
    const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    for (let run = 0; run < 300; run++) {
      const rows = Array.from({ length: 1 + Math.floor(rnd() * 12) }, () => MATRIX[Math.floor(rnd() * MATRIX.length)].row);
      const today = dashboardNoteFigures(rows, AS_OF);
      const finance = summarizeNoteBook(rows, AS_OF);
      expect(today.delinquentCount).toBe(finance.lateCount);
      expect(today.activeCount).toBe(finance.openCount);
      expect(today.outstanding).toBeCloseTo(finance.openBalance, 6);
    }
  });

  it("a note stored as 'delinquent' with a future due date is open AND late on both doors", () => {
    const row: Row = { status: "delinquent", nextPaymentDate: "2026-12-30", delinquencyStatus: "current", currentBalance: "5000" };
    const today = dashboardNoteFigures([row], AS_OF);
    const finance = summarizeNoteBook([row], AS_OF);
    expect(finance.lateCount).toBe(1);
    expect(today.delinquentCount).toBe(1);
    expect(today.activeCount).toBe(1);
    expect(today.outstanding).toBe(5000);
  });

  it("an 'active' note on a '30_days' ladder status with a future due date is late on NEITHER door", () => {
    const row: Row = { status: "active", nextPaymentDate: "2026-12-30", delinquencyStatus: "30_days", currentBalance: "5000" };
    expect(summarizeNoteBook([row], AS_OF).lateCount).toBe(0);
    expect(dashboardNoteFigures([row], AS_OF).delinquentCount).toBe(0);
    expect(dashboardNoteFigures([row], AS_OF).activeCount).toBe(1);
  });

  it("a note with no determinable due date is open but not counted late (refuse, don't fabricate)", () => {
    for (const nextPaymentDate of [null, "not-a-date", "2026-02-30"]) {
      const row: Row = { status: "active", nextPaymentDate, currentBalance: "100" };
      expect(classifyNote(row, AS_OF).standing).toBe("unknown");
      expect(dashboardNoteFigures([row], AS_OF)).toMatchObject({ activeCount: 1, delinquentCount: 0, outstanding: 100 });
    }
  });
});

describe("the module and both routes adopt the rule (source, comments stripped)", () => {
  const read = (p: string) => stripComments(readFileSync(join(__dirname, "../..", p), "utf8"));

  it("dashboardNoteFigures classifies with classifyNote and keeps no rule of its own", () => {
    const src = read("shared/notes/dashboardNoteFigures.ts");
    expect(src).toMatch(/import\s*\{[^}]*\bclassifyNote\b[^}]*\}\s*from\s*["']\.\/noteBook["']/);
    expect(src).toContain("classifyNote(");
    expect(src).not.toMatch(/new\s+Date\s*\(/);
    expect(src).not.toMatch(/\.getTime\s*\(/);
    expect(src).not.toMatch(/delinquencyStatus/);
    expect(src).not.toMatch(/\.status\s*===?\s*["']/);
  });

  /** The body of one `api.get("<path>", …)` registration, up to the next registration. */
  function routeBody(src: string, path: string): string {
    const start = src.indexOf(`api.get("${path}"`);
    expect(start, `${path} is registered`).toBeGreaterThanOrEqual(0);
    const next = src.indexOf("api.get(", start + 1);
    return src.slice(start, next === -1 ? undefined : next);
  }

  for (const path of ["/api/notes/book-summary", "/api/notes/finance-figures"]) {
    it(`${path} reads the real book only and reports the sample notes it left out`, () => {
      const body = routeBody(read("server/routes-finance.ts"), path);
      expect(body).toMatch(/readAllNotes\(\s*org\.id\s*,\s*\{\s*realOnly:\s*true\s*\}\s*\)/);
      expect(body).not.toMatch(/readAllNotes\(\s*org\.id\s*\)/);
      expect(body).toMatch(/sampleNotesExcluded:\s*sample\.notes/);
      expect(body).toContain("countSampleBook(org.id)");
    });
  }

  it("the Today widgets render the server's count and never re-derive delinquency", () => {
    const src = read("client/src/components/dashboard/type-specific-widgets.tsx");
    expect(src).not.toMatch(/delinquencyStatus|nextPaymentDate|daysPastDue/);
  });
});
