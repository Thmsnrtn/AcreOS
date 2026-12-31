/**
 * Founder ruling 2026-12-20, item 5: `classifyNote` decides what a note is,
 * everywhere. Its population is the OPEN notes (stored "active" OR
 * "delinquent"), and a note is late when it calls it late.
 *
 * A reader that narrows to stored "active" — in SQL or in a JS filter — drops
 * every stored-"delinquent" note: the note the operator most needs to see
 * leaves the count, the balance, the monthly figure and the late count. That
 * shape survived the first ruling-5 pass in a dozen readers (Pax's book
 * context and totals, the dashboard stats, the VA briefing, the P&L, the
 * forecaster, the stress test, the past-maturity alert, the agent's
 * delinquency check…).
 *
 * This gate reads the WHOLE server (`listServerSources`, parsed, never a
 * regex scan) for every way to say "stored active only" about a note, and
 * holds the survivors to a register: each remaining site is an ACTION on a
 * borrower that must only touch active notes, or a breakdown labelled by
 * stored status, with the exact count per file and the reason. A new
 * active-only figure fails here; so does a register entry whose site is gone.
 *
 * The behaviour half is noteFiguresReadOpenNotes.realdb.test.ts (one note of
 * each shape on a real database, every conformed reader driven).
 */
import fs from "node:fs";
import ts from "typescript";
import { describe, it, expect, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import path from "node:path";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { stripComments } from "../helpers/stripComments";
import { OPEN_NOTE_STATUSES } from "../../shared/notes/noteBook";
import { openNote } from "../../server/storage/openNotes";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** Files the server walk must reach, at least. */
const SERVER_FILE_FLOOR = 1500;

const isActive = (e: ts.Node | undefined): boolean =>
  !!e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && e.text === "active";

/** `notes.status` / `schema.notes.status` — the notes table's status column. */
const isNotesStatusColumn = (e: ts.Node | undefined): boolean =>
  !!e &&
  ts.isPropertyAccessExpression(e) &&
  e.name.text === "status" &&
  ((ts.isIdentifier(e.expression) && e.expression.text === "notes") ||
    (ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "notes"));

/** A JS value named like a note: `n`, `nn`, `note`, `aNote`, `noteRow`… */
const isNoteLike = (e: ts.Node | undefined): boolean =>
  !!e &&
  ts.isPropertyAccessExpression(e) &&
  e.name.text === "status" &&
  ts.isIdentifier(e.expression) &&
  (/^n{1,2}$/.test(e.expression.text) || /note/i.test(e.expression.text));

/**
 * Every "stored active only" about a note in one source text. Shapes:
 *   eq      eq(notes.status, "active")
 *   inArray inArray(notes.status, ["active"])            (a one-status list)
 *   sql     sql`… ${notes.status} = 'active' …`
 *   js      n.status === "active" / note.status == 'active' (either side)
 */
function activeOnlyNoteSites(fileName: string, text: string): Array<{ shape: string; line: number }> {
  const sf = parseSource(fileName, text);
  const out: Array<{ shape: string; line: number }> = [];
  const at = (n: ts.Node, shape: string) => out.push({ shape, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const [a, b] = n.arguments;
      if (n.expression.text === "eq" && isNotesStatusColumn(a) && isActive(b)) at(n, "eq");
      if (
        n.expression.text === "inArray" &&
        isNotesStatusColumn(a) &&
        b &&
        ts.isArrayLiteralExpression(b) &&
        b.elements.length > 0 &&
        b.elements.every((el) => isActive(el))
      )
        at(n, "inArray");
    }
    if (ts.isTemplateExpression(n)) {
      n.templateSpans.forEach((span) => {
        if (isNotesStatusColumn(span.expression) && /^\s*=\s*'active'/.test(span.literal.text)) at(span, "sql");
      });
    }
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) &&
      ((isNoteLike(n.left) && isActive(n.right)) || (isNoteLike(n.right) && isActive(n.left)))
    )
      at(n, "js");
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * The sites that stay active-only on purpose. Exact count per file; a reason
 * each. These ACT on a borrower or a lender's book, where a stored-"delinquent"
 * note belongs to the dunning ladder, not to the routine send.
 */
const ACTIVE_ONLY_ON_PURPOSE: Record<string, { count: number; reason: string }> = {
  "server/services/notePaymentDueDetector.ts": {
    count: 2,
    reason: "Payment-due notices to the borrower. A stored-delinquent note is the ladder's; a routine due notice on top of a delinquency notice is a second, contradictory message.",
  },
  "server/storage/paymentRemindersRepo.ts": {
    count: 5,
    reason: "The reminder scheduler's work-sets (upcoming, due, overdue reminders). Same split as the due detector: delinquent notes are dunned by the ladder.",
  },
  "server/services/lenderStripeNotices.ts": {
    count: 1,
    reason: "Names the notes autopay stopped drawing on. The same notes the autopay draw below reads: one it was not drawing on has not stopped.",
  },
  "server/services/achAutopay.ts": {
    count: 1,
    reason: "Autopay draws. Drawing a delinquent borrower's account automatically is a servicing decision the lender makes, not a default.",
  },
  // 2026-12-20, later the same day: periodic statements and the servicing
  // wind-down notice USED to be registered here, as open questions. Founder
  // ruling (#1043, comment 7898071254) answered both YES — statements go to
  // stored-delinquent borrowers ("statement duties do not pause when a
  // borrower falls behind"), and the wind-down notice reaches them. Both now
  // read openNote() and are pinned in CONFORMED below; re-adding either here
  // would need a new founder ruling. No ruling was asked or given on the due
  // notices, the reminder work-sets or autopay, which stay registered.
  "server/routes-finance.ts": {
    count: 1,
    reason: "portfolio-summary's statusBreakdown: a slice LABELLED by stored status ('active'), beside its own 'delinquent' slice. The figures above it read openNotes().",
  },
};

/**
 * The readers this pass conformed. Each must still adopt the open population
 * (a member that silently stops matching reads as a failure, not as clean).
 */
const CONFORMED: Array<{ file: string; adopts: RegExp; atLeast: number }> = [
  { file: "server/storage/bookAggregates.ts", adopts: /\bopenNote\(\)/g, atLeast: 3 },
  { file: "server/storage/paxBookContext.ts", adopts: /\bopenNote\(\)/g, atLeast: 4 },
  { file: "server/storage/workspaceActivityRepo.ts", adopts: /\bopenNote\(\)/g, atLeast: 2 },
  { file: "server/storage/vaBriefingFigures.ts", adopts: /\bopenNote\(\)|\bsummarizeNoteBook\(/g, atLeast: 2 },
  { file: "server/storage/noteRepo.ts", adopts: /\bopenNote\(\)/g, atLeast: 2 },
  { file: "server/services/portfolioHealth.ts", adopts: /\bopenNote\(\)/g, atLeast: 1 },
  // 4 until 2026-12-28: the payment calendar, one of the four readers, had no screen and was removed.
  { file: "server/services/financeEnhancements.ts", adopts: /\bopenNote\(\)/g, atLeast: 3 },
  { file: "server/services/cashFlowForecaster.ts", adopts: /\bopenNote\(\)/g, atLeast: 4 },
  { file: "server/services/portfolioPnl.ts", adopts: /\bopenNote\(\)/g, atLeast: 1 },
  { file: "server/services/bookkeeping.ts", adopts: /\bopenNotes\(/g, atLeast: 1 },
  { file: "server/services/core-agents.ts", adopts: /\blateOpenNotes\(|\bclassifyNote\(/g, atLeast: 2 },
  { file: "server/routes-finance.ts", adopts: /\bopenNotes\(/g, atLeast: 2 },
  { file: "server/routes-data-intelligence.ts", adopts: /\bopenNote\(\)/g, atLeast: 1 },
  // server/routes-dashboard.ts left this list on 2026-12-30: its one reader, the
  // "Notes deployed" goal, now counts notes started in the goal's dates
  // (services/goalProgress.ts), and one paid off since was still started.
  // Founder ruling 2026-12-20 (#1043 comment 7898071254): both borrower
  // messages reach stored-delinquent borrowers.
  { file: "server/services/periodicStatements/index.ts", adopts: /\bopenNote\(\)/g, atLeast: 1 },
  { file: "server/services/borrower/servicingWindDown.ts", adopts: /\bopenNote\(\)/g, atLeast: 1 },
];

describe("note figures read the open notes (founder ruling 2026-12-20, item 5)", () => {
  it("openNote() is OPEN_NOTE_STATUSES in SQL — the same list classifyNote reads", () => {
    const q = new PgDialect().sqlToQuery(openNote());
    expect(q.sql).toMatch(/"notes"\."status" in \(\$1, \$2\)/);
    expect(q.params).toEqual([...OPEN_NOTE_STATUSES]);
    expect(q.params).toContain("delinquent");
  });

  it("every active-only note read in server/ is a named action or a labelled breakdown", () => {
    const files = listServerSources();
    expect(files.length, "the server walk reached its floor").toBeGreaterThanOrEqual(SERVER_FILE_FLOOR);
    const found: Record<string, number> = {};
    const where: string[] = [];
    for (const f of files) {
      const sites = activeOnlyNoteSites(f, fs.readFileSync(f, "utf8"));
      if (sites.length === 0) continue;
      found[rel(f)] = sites.length;
      for (const s of sites) where.push(`${rel(f)}:${s.line} (${s.shape})`);
    }
    const unexplained = Object.keys(found).filter((f) => !ACTIVE_ONLY_ON_PURPOSE[f]);
    expect(
      unexplained,
      `active-only note reads with no reason on file — conform them to openNote()/openNotes(), or name the action:\n${where.join("\n")}`,
    ).toEqual([]);
    for (const [file, { count }] of Object.entries(ACTIVE_ONLY_ON_PURPOSE)) {
      expect(found[file] ?? 0, `${file}: register says ${count} active-only site(s); the code has ${found[file] ?? 0}. Re-decide and update the register.`).toBe(count);
    }
  });

  it.each(CONFORMED)("$file still reads the open population", ({ file, adopts, atLeast }) => {
    const text = stripComments(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"));
    expect((text.match(adopts) ?? []).length).toBeGreaterThanOrEqual(atLeast);
    expect(activeOnlyNoteSites(file, text).length, `${file} carries no unregistered active-only read`).toBe(ACTIVE_ONLY_ON_PURPOSE[file]?.count ?? 0);
  });
});

describe("canaries: the analyser sees every shape and is fooled by none of the decoys", () => {
  const shapes: Array<[string, string, string]> = [
    ["eq", "eq", `db.select().from(notes).where(and(eq(notes.organizationId, 1), eq(notes.status, "active")));`],
    ["eq single quotes", "eq", `db.select().from(notes).where(eq(notes.status, 'active'));`],
    ["eq through a namespace", "eq", `db.select().from(schema.notes).where(eq(schema.notes.status, "active"));`],
    ["one-status inArray", "inArray", `db.select().from(notes).where(inArray(notes.status, ["active"]));`],
    ["sql template", "sql", "db.select({ n: sql`count(*) filter (where ${notes.status} = 'active')` }).from(notes);"],
    ["js filter", "js", `const a = all.filter((n) => n.status === "active");`],
    ["js filter, reversed", "js", `const a = all.filter((note) => 'active' == note.status);`],
    ["js filter, named", "js", `for (const noteRow of rows) if (noteRow.status === "active") k++;`],
  ];
  it.each(shapes)("sees %s", (_label, shape, src) => {
    expect(activeOnlyNoteSites("canary.ts", src).map((s) => s.shape)).toEqual([shape]);
  });

  const decoys: Array<[string, string]> = [
    ["a comment naming the shape", `// eq(notes.status, "active") was the old rule\nconst x = 1;`],
    ["a string naming the shape", `const doc = 'eq(notes.status, "active")';`],
    ["the open population", `db.select().from(notes).where(inArray(notes.status, ["active", "delinquent"]));`],
    ["another status", `db.select().from(notes).where(eq(notes.status, "delinquent"));`],
    ["another table", `db.select().from(campaigns).where(eq(campaigns.status, "active"));`],
    ["another entity in JS", `if (campaign.status === "active") go();`],
    ["openNote()", `db.select().from(notes).where(and(eq(notes.organizationId, 1), openNote()));`],
  ];
  it.each(decoys)("ignores %s", (_label, src) => {
    expect(activeOnlyNoteSites("decoy.ts", src)).toEqual([]);
  });
});
