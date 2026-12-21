/**
 * The originated-note book has ONE definition of "performing" / "late"
 * (shared/notes/noteBook.ts, over shared/notes/delinquency.ts `daysPastDue`).
 *
 * Staging 2026-12-04: Finance tiles said "Active Notes 2 · Performing 2/2 ·
 * $29,500" over a table of THREE notes ($50,450) in which both counted notes
 * were 215 and 396 days late. Three computations, three answers.
 *
 * These tests are behavioural: they drive the same functions the page renders
 * and fail on the semantic defect (a late note counted performing, a note
 * dropped from the denominator, tile and row disagreeing), not on a name.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyNote, summarizeNoteBook, noteRowHealth, describeNoteBookScope,
} from "../../shared/notes/noteBook";
import { daysPastDue } from "../../shared/notes/delinquency";
import { computeNoteDelinquency } from "../../server/services/notes/acquiredNoteSchedule";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";
import { dashboardNoteFigures } from "../../shared/notes/dashboardNoteFigures";
import { buildSampleFixtures } from "../../server/services/onboarding/sampleSeeder";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const NOW = new Date("2026-12-04T15:00:00Z");
const iso = (daysFromNow: number) =>
  new Date(NOW.getTime() + daysFromNow * 86_400_000).toISOString().slice(0, 10);
const note = (status: string, nextPaymentDate: string | null, bal = 1000, mo = 100) =>
  ({ status, nextPaymentDate, currentBalance: String(bal), monthlyPayment: String(mo) }) as any;

/** The staging book, exactly as the page saw it. */
const STAGING = [
  note("delinquent", "2025-05-04", 20950),
  note("active", "2026-05-04", 16400),
  note("active", "2025-11-04", 13100),
];

describe("one rule for tiles and rows", () => {
  it("the staging book: no late note is counted performing, nothing is dropped, $ matches the table", () => {
    const s = summarizeNoteBook(STAGING, NOW);
    expect(s.openCount).toBe(3);
    expect(s.performingCount).toBe(0);
    expect(s.lateCount).toBe(3);
    expect(s.openBalance).toBe(50450);
    const m = financeBookFigures(STAGING as any, NOW).investor;
    expect(m.performingCount).toBe(0);
    expect(m.activeCount).toBe(3);
    expect(m.principalOutstanding).toBe(50450);
  });

  it("randomised books: tile counts equal the count of row labels, for every mix", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const statuses = ["active", "active", "delinquent", "paid_off", "defaulted", "pending"];
    for (let run = 0; run < 200; run++) {
      const notes = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () =>
        note(
          statuses[Math.floor(rnd() * statuses.length)],
          rnd() < 0.12 ? null : iso(Math.floor(rnd() * 120) - 70),
          Math.floor(rnd() * 90000), Math.floor(rnd() * 900),
        ));
      const s = summarizeNoteBook(notes, NOW);
      const rows = notes.map((n) => noteRowHealth(n, NOW));
      const lateRows = rows.filter((r) => r.standing === "late");
      expect(s.lateCount).toBe(lateRows.length);
      // a row says "late" iff its label says so
      for (const r of lateRows) expect(r.label).toMatch(/late|Delinquent/);
      for (const r of rows.filter((r) => r.standing !== "late")) expect(r.label).not.toMatch(/ late$/);
      expect(s.performingCount + s.lateCount + s.unknownCount).toBe(s.openCount);
      expect(s.openCount + s.excludedCount).toBe(notes.length);
      const hero = financeBookFigures(notes as any, NOW).investor;
      expect(hero.performingCount).toBe(s.performingCount);
      expect(hero.activeCount).toBe(s.openCount);
      expect(hero.principalOutstanding).toBeCloseTo(s.openBalance, 6);
      // Today's note widgets: the same rule (founder ruling 2026-12-20, item 5).
      const today = dashboardNoteFigures(notes, NOW);
      expect(today.delinquentCount).toBe(s.lateCount);
      expect(today.activeCount).toBe(s.openCount);
      expect(today.outstanding).toBeCloseTo(s.openBalance, 6);
    }
  });

  it("agrees with the aging engine's delinquency (days > 0 ⇔ late), so there is no second rule", () => {
    for (let d = -40; d <= 40; d++) {
      const due = iso(d);
      const engine = computeNoteDelinquency({ nextPaymentDate: due, asOf: NOW }).daysDelinquent;
      expect(daysPastDue(due, NOW)).toBe(engine);
      const { standing } = classifyNote({ status: "active", nextPaymentDate: due }, NOW);
      expect(standing === "late").toBe(engine > 0);
    }
  });

  it("a note with no due date is neither performing nor claimed current", () => {
    expect(classifyNote({ status: "active", nextPaymentDate: null }, NOW).standing).toBe("unknown");
    expect(noteRowHealth(note("active", null), NOW).label).not.toBe("Current");
  });

  it("a tile that excludes notes says what it excludes", () => {
    const s = summarizeNoteBook([note("active", iso(10)), note("paid_off", iso(10)), note("defaulted", iso(-90))], NOW);
    expect(describeNoteBookScope(s)).toContain("excludes 1 paid off, 1 defaulted");
    expect(s.openCount).toBe(1);
  });
});

describe("the sample note book is true under the rule", () => {
  it("note_investor seeds two current and one clearly late, and its balance totals match", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const fx = buildSampleFixtures(1, "note_investor");
      const s = summarizeNoteBook(fx.notes as any, new Date());
      expect(fx.notes).toHaveLength(3);
      expect(s.performingCount).toBe(2);
      expect(s.lateCount).toBe(1);
      expect(s.openBalance).toBe(20950 + 16400 + 13100);
      const late = (fx.notes as any[]).find((n) => classifyNote(n, new Date()).standing === "late");
      expect(classifyNote(late, new Date()).daysPastDue).toBeGreaterThanOrEqual(30);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the real surfaces consume the shared rule", () => {
  const read = (p: string) => stripComments(readFileSync(join(__dirname, "../..", p), "utf8"));
  it("Finance page tiles and row chip come from noteBook, not a local filter", () => {
    const src = read("client/src/pages/finance.tsx");
    // The tiles are noteBook's rule summed over the WHOLE book by the server
    // (DEFECT-0171): the page reads them through useFinanceBookFigures and
    // never re-sums its capped note list.
    expect(src).toContain("useFinanceBookFigures(");
    expect(src).not.toContain("summarizeNoteBook(");
    expect(read("shared/notes/personaFinanceMetrics.ts")).toMatch(/export function financeBookFigures[\s\S]*summarizeNoteBook\(/);
    expect(src).toContain("noteRowHealth(");
    expect(src).not.toMatch(/filter\(\s*\(?n\)?\s*=>\s*n\.status\s*===\s*['"]active['"]\s*\)/);
    expect(src).not.toMatch(/days late`/);
  });
  it("Today's note widgets classify with noteBook, not a rule of their own (ruling 2026-12-20 #5)", () => {
    expect(read("shared/notes/dashboardNoteFigures.ts")).toContain("classifyNote(");
  });
  it("the investor hero takes no server-supplied delinquent count", () => {
    expect(read("client/src/components/finance/PersonaFinanceHero.tsx")).not.toMatch(/delinquentCount=\{/);
  });
});
