/**
 * Founder ruling 2026-12-20, item 5 — "classifyNote wins everywhere, Today
 * reads it." One delinquency rule for the originated book, on every surface.
 *
 * #1548 conformed the Finance tiles and the Today note widgets. Seven more
 * sites carried their own rule (the hand-off's "Where the rules still differ"):
 *
 *   today-cash          Today cash panel late count: stored status alone
 *   portfolio-summary   `status === "active"` population; dropped stored-"delinquent"
 *   aging-report        same population; no due date read as "current"
 *   servicer-book       serviced count / UPB / fees over `status === "active"`
 *   notes-delinquent    GET /api/notes/delinquent: active AND due <= now
 *   note-risk           the high-churn-risk alert read the `delinquencyStatus` ladder
 *   servicer-copy       "all current" while open notes had no due date
 *
 * The rule (shared/notes/noteBook.ts): population = open notes (stored
 * "active" or "delinquent"); late = standing "late" (stored "delinquent" OR a
 * calendar day or more past due); no due date = "unknown", never current.
 *
 * Three kinds of proof, over the SAME population list (SITES):
 *   1. behaviour — a status × due date × ladder matrix (plus random books) fed
 *      through every pure function, each asserted equal to classifyNote /
 *      summarizeNoteBook note by note;
 *   2. source — comment-stripped, each site's span adopts the rule and no
 *      longer carries the old one (with a per-member vacuity floor, so a span
 *      that silently stopped matching reads as a failure, not as clean);
 *   3. the real-DB half lives in noteWidgetsReadTheWholeBook.realdb.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { classifyNote, summarizeNoteBook, OPEN_NOTE_STATUSES } from "../../shared/notes/noteBook";
import {
  agingReport,
  lateNotes,
  noteRiskFromBook,
  openNotes,
  portfolioDelinquency,
} from "../../shared/notes/noteBookReports";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";
import { dashboardNoteFigures } from "../../shared/notes/dashboardNoteFigures";

// withSampleFlag reads the org's sample parcels; the database is not under test.
vi.mock("../../server/db", () => ({
  db: { select: () => ({ from: () => ({ where: async () => [{ id: 4 }, { id: 9 }] }) }) },
}));

const root = resolve(__dirname, "../..");
const read = (rel: string) => stripComments(readFileSync(resolve(root, rel), "utf8"));

/**
 * The alert's serious-risk threshold, measured from behaviour rather than
 * imported (the constant is module-private): the fewest days past due at
 * which a late "active" note counts at risk.
 */
const SERIOUS_RISK_DAYS_PAST_DUE = (() => {
  for (let d = 1; d <= 400; d++) {
    const due = new Date(Date.UTC(2026, 11, 20) - d * 24 * 60 * 60 * 1000);
    if (noteRiskFromBook([{ status: "active", nextPaymentDate: due, currentBalance: "1" }], new Date("2026-12-20T15:00:00Z")).atRiskCount === 1) return d;
  }
  return Number.NaN;
})();

// ── the note matrix ──────────────────────────────────────────────────────────
const AS_OF = new Date("2026-12-20T15:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number, hourUtc = 12) => new Date(Date.UTC(2026, 11, 20, hourUtc) + days * DAY);

const STATUSES = ["active", "delinquent", "paid_off", "defaulted", "pending", "foreclosed", "sold", null] as const;
const DUES: Array<[string, string | Date | null]> = [
  ["none", null],
  ["impossible-day", "2026-02-30"],
  ["-120d", at(-120)],
  ["-91d", at(-91)],
  ["-90d", at(-90)],
  ["-61d", at(-61)],
  ["-45d", at(-45)],
  ["-31d", at(-31)],
  ["-30d", at(-30)],
  ["-16d", at(-16)],
  ["-15d", at(-15)],
  ["-1d", at(-1)],
  ["-1d late-night", at(-1, 23)],
  ["today earlier", at(0, 1)],
  ["today later", at(0, 23)],
  ["today iso", "2026-12-20"],
  ["+1d", at(1)],
  ["+20d", at(20)],
];
const LADDER = ["current", "early_delinquent", "delinquent", "seriously_delinquent", "default_candidate", "30_days", null] as const;

interface MatrixNote {
  id: number;
  label: string;
  status: string | null;
  nextPaymentDate: string | Date | null;
  delinquencyStatus: string | null;
  currentBalance: string;
  monthlyPayment: string;
  serviceFee: string;
  originalPrincipal: string;
  taxEscrowEnabled: boolean;
  taxEscrowBalance: string;
}

const MATRIX: MatrixNote[] = [];
{
  let id = 1;
  for (const status of STATUSES) for (const [dl, due] of DUES) for (const ladder of LADDER) {
    MATRIX.push({
      id,
      label: `${status}/${dl}/${ladder}`,
      status,
      nextPaymentDate: due,
      delinquencyStatus: ladder,
      currentBalance: String(1000 + id),
      monthlyPayment: String(10 + (id % 7)),
      serviceFee: String(id % 3),
      originalPrincipal: String(2000 + id),
      taxEscrowEnabled: id % 2 === 0,
      taxEscrowBalance: String(id % 5),
    });
    id += 1;
  }
}

const standing = (n: MatrixNote) => classifyNote(n, AS_OF).standing;
const ids = (xs: Array<{ id: number }>) => xs.map((x) => x.id).sort((a, b) => a - b);
const idsWhere = (pred: (n: MatrixNote) => boolean) => ids(MATRIX.filter(pred));

/** Deterministic PRNG for the random books. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
function randomBook(seed: number): MatrixNote[] {
  const r = rng(seed);
  const n = Math.floor(r() * 40);
  return Array.from({ length: n }, (_unused, i) => ({ ...MATRIX[Math.floor(r() * MATRIX.length)], id: i + 1 }));
}

// ── the population of surfaces ───────────────────────────────────────────────
interface Site {
  id: string;
  file: string;
  /** The span this site occupies: from `start` to the first `end` after it. */
  start: string;
  end: string;
  /** Each must appear in the span: the site adopts the one rule. */
  adopts: RegExp[];
  /** None may appear in the span: the old rule. */
  forbids: RegExp[];
}

// (2026-12-21) The rule is unchanged; the day it is asked about is now the
// lender's calendar day (lenderCalendarDay) on every Finance and Today figure.
// Measured against the clock, a payment was late on the evening it fell due.
const SITES: Site[] = [
  {
    id: "today-cash",
    file: "server/routes-today.ts",
    start: "sampleParcels = await samplePropertyIds(orgId);",
    end: "const projected30",
    // (2026-12-22) The lender's day is read once and both figures use it.
    adopts: [/const today = await lenderCalendarDay\(orgId\);\s*const activeNotes = openNotes\(realNotes, today\)/, /const lateCount = summarizeNoteBook\(realNotes, today\)\.lateCount/],
    forbids: [/\.status === "late"/, /\.status === "delinquent"/, /\.status === "active"/, /delinquencyStatus/],
  },
  {
    id: "portfolio-summary",
    file: "server/routes-finance.ts",
    start: 'api.get("/api/finance/portfolio-summary"',
    end: 'api.get("/api/finance/delinquency"',
    adopts: [/const activeNotes = openNotes\(allNotes, now\)/, /const asOf = await lenderCalendarDay\(org\.id\)/, /portfolioDelinquency\(allNotes, asOf\)/],
    forbids: [/activeNotes\s*=\s*allNotes\.filter/, /daysPastDue\(/, /delinquencyStatus/],
  },
  {
    id: "aging-report",
    file: "server/routes-finance.ts",
    start: 'api.get("/api/finance/delinquency"',
    end: 'api.get("/api/finance/projections"',
    adopts: [/const asOf = await lenderCalendarDay\(org\.id\)/, /agingReport\(allNotes, asOf\)/],
    forbids: [/status === ['"]active['"]/, /Math\.floor\(\(now\.getTime\(\)/, /delinquencyStatus/],
  },
  {
    id: "servicer-book",
    file: "shared/notes/personaFinanceMetrics.ts",
    start: "function servicerBookMetrics(",
    end: "export function servicerMetricsFrom",
    adopts: [/classifyNote\(n, asOf\)\.standing !== "excluded"/],
    forbids: [/status === "active"/, /\bACTIVE\b/, /delinquencyStatus/],
  },
  {
    id: "notes-delinquent",
    file: "server/routes-finance.ts",
    start: 'api.get("/api/notes/delinquent"',
    end: 'api.get("/api/notes/:id"',
    adopts: [/lateNotes\(await readAllNotes\(org\.id\), await lenderCalendarDay\(org\.id\)\)/, /withSampleFlag\(org\.id, late\)/],
    forbids: [/getDelinquentNotes/, /status === ['"]active['"]/],
  },
  {
    id: "note-risk",
    file: "server/storage/bookAggregates.ts",
    start: "export async function noteRiskFigures(",
    end: "export async function leadStageFigures(",
    // 2026-12-20: the open-status narrowing is now the shared `openNote()`
    // (server/storage/openNotes.ts), itself pinned to OPEN_NOTE_STATUSES in
    // noteFiguresReadOpenNotes.test.ts.
    adopts: [/noteRiskFromBook\(rows, asOf\)/, /openNote\(\)/],
    forbids: [/delinquencyStatus/, /seriously_delinquent/, /default_candidate/, /= 'active'/],
  },
  {
    id: "servicer-copy",
    file: "client/src/components/dashboard/type-specific-widgets.tsx",
    start: "function NoteServicerWidgets(",
    end: "function PersonaStat(",
    adopts: [/book\.unknownCount/, /no due date/],
    forbids: [/sub=\{delinquent > 0 \? "past due — needs outreach" : "all current"\}/],
  },
];

function spanOf(site: Site): string {
  const src = read(site.file);
  const a = src.indexOf(site.start);
  if (a < 0) return "";
  const b = src.indexOf(site.end, a + site.start.length);
  return b < 0 ? "" : src.slice(a, b);
}

describe("the population: every site the hand-off named is enumerated and read", () => {
  it("lists exactly the seven sites", () => {
    expect(SITES.map((s) => s.id)).toEqual([
      "today-cash", "portfolio-summary", "aging-report", "servicer-book", "notes-delinquent", "note-risk", "servicer-copy",
    ]);
  });

  it.each(SITES.map((s) => [s.id, s] as const))("%s: the span is found and is not vacuous", (_id, site) => {
    const span = spanOf(site);
    expect(span.length, `${site.id}: start/end anchors no longer found in ${site.file}`).toBeGreaterThan(200);
    // Vacuity: at least one adopted token is present, so an empty or wrong span
    // can never pass the `forbids` check by containing nothing.
    expect(site.adopts.some((re) => re.test(span))).toBe(true);
  });
});

describe("source: each site adopts the one rule and has dropped the old one (comments stripped)", () => {
  it.each(SITES.map((s) => [s.id, s] as const))("%s", (_id, site) => {
    const span = spanOf(site);
    for (const re of site.adopts) expect(span, `${site.id} must contain ${re}`).toMatch(re);
    for (const re of site.forbids) expect(span, `${site.id} must not contain ${re}`).not.toMatch(re);
  });

  it("the report module classifies with classifyNote / summarizeNoteBook and reads no ladder, no stored-status equality", () => {
    const src = read("shared/notes/noteBookReports.ts");
    expect(src).toMatch(/from "\.\/noteBook"/);
    expect(src).not.toMatch(/delinquencyStatus/);
    expect(src).not.toMatch(/\.status\s*===/);
    expect(src).not.toMatch(/new Date\(\)/);
    // Every exported function body names the rule.
    const fns = [...src.matchAll(/export function (\w+)/g)].map((m) => m[1]);
    // 2026-12-20: + mostLateNote (the servicer Map strip's worst late note, built
    // on lateNotes + classifyNote over the whole book).
    expect(fns.sort()).toEqual(["agingReport", "lateNotes", "mostLateNote", "noteRiskFromBook", "openNotes", "portfolioDelinquency"]);
    for (const name of fns) {
      const at = src.indexOf(`export function ${name}`);
      const next = src.indexOf("export ", at + 10);
      const body = src.slice(at, next < 0 ? undefined : next);
      expect(body, name).toMatch(/classifyNote\(|summarizeNoteBook\(/);
    }
  });

  it("the serious-risk threshold is the dunning ladder's own `seriouslyDelinquent.min`", () => {
    const src = read("server/services/financeAgent.ts");
    const m = /seriouslyDelinquent:\s*\{\s*min:\s*(\d+)/.exec(src);
    expect(m, "financeAgent DELINQUENCY_THRESHOLDS.seriouslyDelinquent moved").not.toBeNull();
    expect(SERIOUS_RISK_DAYS_PAST_DUE).toBe(Number(m![1]));
  });

  it("OPEN_NOTE_STATUSES is the set classifyNote treats as open (the SQL narrowing cannot drift from it)", () => {
    for (const s of STATUSES) {
      const open = classifyNote({ status: s, nextPaymentDate: at(5) }, AS_OF).standing !== "excluded";
      expect((OPEN_NOTE_STATUSES as readonly string[]).includes(String(s)), String(s)).toBe(open);
    }
  });

  it("the dunning ladder's work-set is left as it is, documented as NOT the delinquency rule", () => {
    const src = readFileSync(resolve(root, "server/storage/paymentRemindersRepo.ts"), "utf8");
    const at = src.indexOf("async getDelinquentNotes(");
    expect(at).toBeGreaterThan(0);
    expect(src.slice(Math.max(0, at - 1200), at)).toMatch(/WORK-SET — not the delinquency rule/);
    // Its only production readers: the ladder tick. The route no longer reads it.
    expect(read("server/services/financeAgent.ts")).toMatch(/storage\.getDelinquentNotes\(orgId\)/);
    expect(read("server/routes-finance.ts")).not.toMatch(/getDelinquentNotes/);
  });
});

// ── behaviour ────────────────────────────────────────────────────────────────
describe("behaviour: every surface agrees with classifyNote, note by note, over the matrix", () => {
  const OPEN = idsWhere((n) => standing(n) !== "excluded");
  const LATE = idsWhere((n) => standing(n) === "late");
  const UNKNOWN = idsWhere((n) => standing(n) === "unknown");
  const PERFORMING = idsWhere((n) => standing(n) === "performing");
  const book = summarizeNoteBook(MATRIX, AS_OF);

  it("the matrix exercises every standing (not vacuous)", () => {
    expect(MATRIX.length).toBe(STATUSES.length * DUES.length * LADDER.length);
    for (const xs of [OPEN, LATE, UNKNOWN, PERFORMING]) expect(xs.length).toBeGreaterThan(0);
    expect(MATRIX.length - OPEN.length).toBeGreaterThan(0);
  });

  it("openNotes (Today cash panel, portfolio-summary population) = classifyNote's open notes", () => {
    expect(ids(openNotes(MATRIX, AS_OF))).toEqual(OPEN);
  });

  it("lateNotes (GET /api/notes/delinquent) = classifyNote's late notes, oldest due first, undated last", () => {
    const late = lateNotes(MATRIX, AS_OF);
    expect(ids(late)).toEqual(LATE);
    const due = late.map((n) => classifyNote(n, AS_OF).daysPastDue);
    // Oldest due date first = most days past due first; undated (null) last.
    const dated = due.filter((d) => d !== null) as number[];
    expect(dated).toEqual([...dated].sort((a, b) => b - a));
    const firstNull = due.indexOf(null);
    if (firstNull >= 0) expect(due.slice(firstNull).every((d) => d === null)).toBe(true);
  });

  it("portfolioDelinquency (portfolio-summary) = summarizeNoteBook", () => {
    const p = portfolioDelinquency(MATRIX, AS_OF);
    expect(p.openCount).toBe(book.openCount);
    expect(p.delinquentCount).toBe(book.lateCount);
    expect(p.delinquencyRate).toBeCloseTo((book.lateCount / book.openCount) * 100, 12);
  });

  it("agingReport (aging report): buckets partition the open notes; the late buckets are exactly classifyNote's late", () => {
    const a = agingReport(MATRIX, AS_OF);
    expect(ids(a.late)).toEqual(LATE);
    expect(ids(a.buckets.current)).toEqual(PERFORMING);
    expect(ids(a.buckets.unknown)).toEqual(UNKNOWN);
    expect(ids([...a.buckets.current, ...a.buckets.unknown, ...a.late])).toEqual(OPEN);
    expect(a.openCount).toBe(book.openCount);
    expect(a.atRiskAmount).toBeCloseTo(book.lateBalance, 6);
    expect(a.delinquencyRate).toBeCloseTo((book.lateCount / book.openCount) * 100, 12);
    const d = (n: MatrixNote) => classifyNote(n, AS_OF).daysPastDue ?? 0;
    expect(a.buckets.days30.every((n) => d(n) <= 30)).toBe(true);
    expect(a.buckets.days60.every((n) => d(n) > 30 && d(n) <= 60)).toBe(true);
    // 2026-12-20: days90Plus used to hold everything past 60 days while every
    // surface labelled it "90+". days90 now carries 61–90 and days90Plus is
    // truly past 90. The old pin (`days90Plus.every(d > 60)`) is kept in its
    // strict form below; each late bucket is also asserted non-empty, so the
    // bounds cannot pass over an empty bucket.
    expect(a.buckets.days90.every((n) => d(n) > 60 && d(n) <= 90)).toBe(true);
    expect(a.buckets.days90Plus.every((n) => d(n) > 90)).toBe(true);
    for (const b of ["days30", "days60", "days90", "days90Plus"] as const) {
      expect(a.buckets[b].length, `${b} is empty: its bounds are unproven`).toBeGreaterThan(0);
    }
    expect(ids([...a.buckets.days30, ...a.buckets.days60, ...a.buckets.days90, ...a.buckets.days90Plus])).toEqual(LATE);
  });

  it("servicerBookMetrics (servicer hero) counts the open book: count, UPB and fees", () => {
    const s = financeBookFigures(MATRIX, AS_OF).servicer;
    const open = MATRIX.filter((n) => standing(n) !== "excluded");
    expect(s.servicedBookCount).toBe(book.openCount);
    expect(s.servicedUpb).toBeCloseTo(book.openBalance, 6);
    expect(s.monthlyFeeIncome).toBe(open.reduce((x, n) => x + Number(n.serviceFee), 0));
    expect(s.hasFeeSchedule).toBe(open.some((n) => Number(n.serviceFee) > 0));
  });

  it("noteRiskFromBook (high-churn-risk alert): denominator = open; at risk = late AND ≥ the ladder's serious threshold — never the ladder column", () => {
    const r = noteRiskFromBook(MATRIX, AS_OF);
    const risky = MATRIX.filter((n) => {
      const c = classifyNote(n, AS_OF);
      return c.standing === "late" && (c.daysPastDue ?? 0) >= SERIOUS_RISK_DAYS_PAST_DUE;
    });
    expect(r.activeCount).toBe(book.openCount);
    expect(r.atRiskCount).toBe(risky.length);
    expect(r.atRiskBalance).toBe(risky.reduce((x, n) => x + Number(n.currentBalance), 0));
    // The ladder label changes nothing: re-label every note and the answer holds.
    for (const ladder of LADDER) {
      expect(noteRiskFromBook(MATRIX.map((n) => ({ ...n, delinquencyStatus: ladder })), AS_OF)).toEqual(r);
    }
  });

  it("dashboardNoteFigures (Today servicer widget) reports classifyNote's unknown count", () => {
    const f = dashboardNoteFigures(MATRIX, AS_OF);
    expect(f.unknownCount).toBe(book.unknownCount);
    expect(f.delinquentCount).toBe(book.lateCount);
    expect(f.activeCount).toBe(book.openCount);
  });

  it("300 random books: every surface's late count and open count equal summarizeNoteBook's", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const b = randomBook(seed);
      const s = summarizeNoteBook(b, AS_OF);
      expect(openNotes(b, AS_OF).length).toBe(s.openCount);
      expect(lateNotes(b, AS_OF).length).toBe(s.lateCount);
      expect(portfolioDelinquency(b, AS_OF).delinquentCount).toBe(s.lateCount);
      expect(agingReport(b, AS_OF).late.length).toBe(s.lateCount);
      expect(agingReport(b, AS_OF).buckets.unknown.length).toBe(s.unknownCount);
      expect(financeBookFigures(b, AS_OF).servicer.servicedBookCount).toBe(s.openCount);
      expect(noteRiskFromBook(b, AS_OF).activeCount).toBe(s.openCount);
      expect(dashboardNoteFigures(b, AS_OF).unknownCount).toBe(s.unknownCount);
    }
  });
});

describe("behaviour: the shapes where the old rules split, pinned by name", () => {
  const note = (status: string, due: string | Date | null, ladder = "current", balance = "1000") =>
    ({ id: 1, status, nextPaymentDate: due, delinquencyStatus: ladder, currentBalance: balance, monthlyPayment: "10", serviceFee: "5" });

  it("a note stored 'delinquent' with a future due date is open and late on every surface", () => {
    const b = [note("delinquent", at(10))];
    expect(openNotes(b, AS_OF)).toHaveLength(1);
    expect(lateNotes(b, AS_OF)).toHaveLength(1);
    expect(portfolioDelinquency(b, AS_OF)).toEqual({ openCount: 1, delinquentCount: 1, delinquencyRate: 100 });
    expect(agingReport(b, AS_OF).buckets.days30).toHaveLength(1);
    expect(financeBookFigures(b, AS_OF).servicer.servicedBookCount).toBe(1);
  });

  it("an active note due TODAY is not late (the old /api/notes/delinquent listed it)", () => {
    for (const due of [at(0, 1), at(0, 23), "2026-12-20"]) {
      const b = [note("active", due)];
      expect(lateNotes(b, AS_OF)).toHaveLength(0);
      expect(agingReport(b, AS_OF).buckets.current).toHaveLength(1);
    }
  });

  it("an active note one calendar day past due is late, even at less than 24 hours (calendar days)", () => {
    const due = new Date("2026-12-19T23:00:00Z"); // 16 hours before AS_OF
    expect(lateNotes([note("active", due)], AS_OF)).toHaveLength(1);
  });

  it("an active note with no due date is 'unknown' in the aging, never 'current'", () => {
    const a = agingReport([note("active", null)], AS_OF);
    expect(a.buckets.unknown).toHaveLength(1);
    expect(a.buckets.current).toHaveLength(0);
    expect(dashboardNoteFigures([note("active", null)], AS_OF).unknownCount).toBe(1);
  });

  it("the alert does not read the ladder: a 'seriously_delinquent' label with a future date is not at risk; a paid-off 'default_candidate' is not even counted", () => {
    expect(noteRiskFromBook([note("active", at(10), "seriously_delinquent")], AS_OF)).toEqual({ activeCount: 1, atRiskCount: 0, atRiskBalance: 0 });
    expect(noteRiskFromBook([note("paid_off", at(-90), "default_candidate")], AS_OF)).toEqual({ activeCount: 0, atRiskCount: 0, atRiskBalance: 0 });
    // A 'current' label 20 days past due IS at risk (the stale column said current).
    expect(noteRiskFromBook([note("active", at(-20), "current", "777")], AS_OF)).toEqual({ activeCount: 1, atRiskCount: 1, atRiskBalance: 777 });
  });
});

describe("the sample label on list rows (ruling 6)", () => {
  it("onSampleParcel is the realNote rule in JS: a row on a sample parcel is sample; no parcel or a real parcel is not", async () => {
    const { onSampleParcel } = await import("../../server/services/onboarding/sampleFilters");
    const sample = new Set([4, 9]);
    expect(onSampleParcel({ propertyId: 4 }, sample)).toBe(true);
    expect(onSampleParcel({ propertyId: 5 }, sample)).toBe(false);
    expect(onSampleParcel({ propertyId: null }, sample)).toBe(false);
    expect(onSampleParcel({}, sample)).toBe(false);
  });

  it("withSampleFlag keeps every row and marks exactly the ones on the org's sample parcels", async () => {
    const { withSampleFlag } = await import("../../server/services/onboarding/sampleFilters");
    const rows = [{ id: 1, propertyId: 4 }, { id: 2, propertyId: 7 }, { id: 3, propertyId: null }, { id: 4, propertyId: 9 }];
    expect(await withSampleFlag(1, rows)).toEqual([
      { id: 1, propertyId: 4, isSample: true },
      { id: 2, propertyId: 7, isSample: false },
      { id: 3, propertyId: null, isSample: false },
      { id: 4, propertyId: 9, isSample: true },
    ]);
  });

  it("GET /api/notes flags its rows through withSampleFlag, and Today's money filter uses the same predicate", () => {
    const fin = read("server/routes-finance.ts");
    const at = fin.indexOf('api.get("/api/notes", isAuthenticated');
    expect(at).toBeGreaterThan(0);
    const span = fin.slice(at, fin.indexOf("api.get(", at + 10));
    expect(span).toMatch(/res\.json\(await withSampleFlag\(org\.id, notes\)\)/);
    expect(read("server/routes-today.ts")).toMatch(/sampleParcels !== null && !onSampleParcel\(x, sampleParcels\)/);
  });
});
