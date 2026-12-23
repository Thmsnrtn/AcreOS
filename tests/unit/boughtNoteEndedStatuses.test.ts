/**
 * One list says when a bought note is over (`shared/notes/acquiredNoteStatus.ts`),
 * and nobody types their own.
 *
 * "paid_off or sold" was written out in a dozen readers, so a note that was
 * foreclosed or written off went on ageing, billing and counting wherever the
 * copy had not heard of it. This reads every source file in server/, shared/
 * and client/src and fails on a hand-typed list of ended statuses, however it
 * is written: an array or Set, an `||`/`&&` chain, a fall-through switch, or SQL
 * text. A single ended status compared alone is a different question ("is it
 * paid off?") and is only flagged when negated, where it means "is it still live?".
 *
 * It parses, so a comment that names the statuses is never read as a list.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { ENDED_NOTE_STATUSES, NOTE_STATUSES, NOTE_STATUS_LABEL, OPEN_ACQUIRED_NOTE_STATUSES } from "@shared/notes/acquiredNoteStatus";

// THIS FILE SWEEPS THE WHOLE REPOSITORY.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const ENDED = new Set<string>(ENDED_NOTE_STATUSES);

interface Hit {
  kind: "list" | "still-live";
  words: string;
}

/** Hand-typed ended lists in one source text. */
function handTypedEndings(src: string, file = "fixture.tsx"): Hit[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const aboutBoughtNotes = /acquiredNote|AcquiredNote|acquired_notes/.test(src);
  const hits: Hit[] = [];
  const list = (words: string[]) => {
    const ended = [...new Set(words.filter((w) => ENDED.has(w)))].sort();
    if (ended.length >= 2) hits.push({ kind: "list", words: ended.join(",") });
  };
  const literal = (n: ts.Node): string | null => (ts.isStringLiteralLike(n) ? n.text : null);
  const isLogical = (n: ts.Node): n is ts.BinaryExpression =>
    ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.BarBarToken || n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken);
  const compared = (n: ts.Node): string[] => {
    if (ts.isParenthesizedExpression(n)) return compared(n.expression);
    if (isLogical(n)) return [...compared(n.left), ...compared(n.right)];
    if (ts.isBinaryExpression(n)) return [literal(n.left), literal(n.right)].filter((w): w is string => w !== null);
    if (ts.isCallExpression(n)) return n.arguments.map(literal).filter((w): w is string => w !== null);
    return [];
  };
  const visit = (n: ts.Node): void => {
    if (ts.isArrayLiteralExpression(n)) list(n.elements.map(literal).filter((w): w is string => w !== null));
    if (ts.isUnionTypeNode(n)) list(n.types.map((t) => (ts.isLiteralTypeNode(t) ? literal(t.literal) : null)).filter((w): w is string => w !== null));
    if (isLogical(n) && !isLogical(n.parent)) list(compared(n));
    // or(eq(status, "x"), eq(status, "y")) / and(ne(…), ne(…))
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && (n.expression.text === "or" || n.expression.text === "and")) list(n.arguments.flatMap(compared));
    if (ts.isCaseBlock(n)) {
      let run: string[] = [];
      for (const c of n.clauses) {
        if (ts.isCaseClause(c)) run.push(literal(c.expression) ?? "");
        if (c.statements.length > 0) {
          list(run);
          run = [];
        }
      }
    }
    const text = ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) ? n.text : null;
    if (text !== null && /(\b(in|any)\b|<>|!=|=)\s*[('\s]/i.test(text)) list([...text.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
    if (aboutBoughtNotes) {
      if (ts.isBinaryExpression(n) && [ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(n.operatorToken.kind)) {
        const word = literal(n.right) ?? literal(n.left);
        if (word && ENDED.has(word)) hits.push({ kind: "still-live", words: word });
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "ne" && n.arguments[1]) {
        const word = literal(n.arguments[1]);
        if (word && ENDED.has(word)) hits.push({ kind: "still-live", words: word });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

/** Hand-typed on purpose. Every entry must still be found, so a fixed one leaves this list. */
const ALLOWED: Array<{ file: string; kind: Hit["kind"]; words: string; why: string }> = [
  { file: "shared/notes/acquiredNoteStatus.ts", kind: "list", words: "charged_off,foreclosed,paid_off,sold", why: "the one list" },
  // The CARRIED book (table `notes`) and other tables have their own words.
  { file: "server/services/notes/acquiredBookRead.ts", kind: "list", words: "foreclosed,paid_off", why: "the carried book's words" },
  { file: "server/services/notes/servicedDelinquency.ts", kind: "list", words: "paid_off,sold", why: "the carried book" },
  { file: "server/services/trust/collateralWatchService.ts", kind: "list", words: "charged_off,paid_off,sold", why: "the carried book, read beside the shared list" },
  { file: "server/routes-finance.ts", kind: "list", words: "foreclosed,paid_off", why: "the carried book's edit form" },
  { file: "server/routes-properties.ts", kind: "list", words: "foreclosed,paid_off,sold", why: "the carried book, on a parcel's delete check" },
  // Words offered to a model as filters over BOTH books; not a rule about what is over.
  { file: "server/ai/tools.ts", kind: "list", words: "charged_off,foreclosed,paid_off,sold", why: "filter words for both books" },
  { file: "server/ai/supportAgent.ts", kind: "list", words: "foreclosed,paid_off,sold", why: "filter words for both books (does not offer written off yet)" },
  { file: "server/routes-finance.ts", kind: "still-live", words: "sold", why: "a subdivision project's status" },
  // "Is it PAID OFF?" and nothing else.
  { file: "server/routes-notes.ts", kind: "still-live", words: "paid_off", why: "a bounced payoff reopens a paid-off note" },
  { file: "server/services/settlementRail/lienRelease.ts", kind: "still-live", words: "paid_off", why: "only a paid-off note gets a lien release" },
  { file: "client/src/pages/note-detail.tsx", kind: "still-live", words: "paid_off", why: "a paid-off note still quotes its zero balance" },
];

/** Readers that must ask the shared list; one that stops importing it has grown its own answer. */
const READERS = [
  "server/routes-notes.ts",
  "server/jobs/acquiredNoteAging.ts",
  "server/services/notes/noteLifecycle.ts",
  "server/services/notes/acquiredBookRead.ts",
  "server/services/notes/delinquencyLadder.ts",
  "server/services/finance/acquiredBook.ts",
  "server/services/billing/activeServicedNotes.ts",
  "server/services/periodicStatements/index.ts",
  "server/services/trust/collateralWatchService.ts",
  "client/src/pages/notes.tsx",
  "client/src/pages/note-detail.tsx",
  "client/src/components/note-record-payment-modal.tsx",
];

function sources(area: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "__tests__") walk(full);
      } else if (/\.tsx?$/.test(e.name) && !/\.(test|d)\.tsx?$/.test(e.name)) out.push(full);
    }
  };
  walk(path.join(ROOT, area));
  return out;
}

describe("the detector", () => {
  it.each([
    ["an array", `const over = ["paid_off", "sold"];`],
    ["a Set", `const over = new Set(["sold", "foreclosed"]);`],
    ["an || chain", `if (note.status === "paid_off" || note.status === "sold") skip();`],
    ["a negated && chain", `const live = a.status !== "sold" && (x || a.status !== "charged_off");`],
    ["a fall-through switch", `switch (s) { case "sold": case "foreclosed": return 1; default: return 2; }`],
    ["a type", `type S = "performing" | "paid_off" | "sold";`],
    ["Drizzle or()", `or(eq(acquiredNotes.status, "paid_off"), eq(acquiredNotes.status, "sold"));`],
    ["SQL text", "sql`${acquiredNotes.status} NOT IN ('paid_off','sold')`;"],
    ["SQL text with <>", `const q = "WHERE status <> 'paid_off' AND status <> 'sold'";`],
  ])("reads %s", (_what, src) => {
    expect(handTypedEndings(src).filter((h) => h.kind === "list")).toHaveLength(1);
  });

  it("reads one ended status used to mean \"still live\", only where bought notes are handled", () => {
    expect(handTypedEndings(`import { acquiredNotes } from "x"; ne(acquiredNotes.status, "sold");`)).toEqual([{ kind: "still-live", words: "sold" }]);
    expect(handTypedEndings(`const n: AcquiredNote = y; if (n.status !== "paid_off") age(n);`)).toEqual([{ kind: "still-live", words: "paid_off" }]);
    expect(handTypedEndings(`if (listing.status !== "sold") show();`)).toEqual([]);
  });

  it("does not read a comment, or one status on its own", () => {
    expect(handTypedEndings(`// was ["paid_off", "sold"]\n/* status IN ('paid_off','sold') */ const a = 1;`)).toEqual([]);
    expect(handTypedEndings(`if (note.status === "paid_off") release();`)).toEqual([]);
  });
});

describe("every reader asks the one list", () => {
  it("no source file types its own", () => {
    const found = new Map<string, number>();
    for (const [area, floor] of [["server", 1_000], ["shared", 200], ["client/src", 700]] as const) {
      const files = sources(area);
      expect(files.length, `${area} was read`).toBeGreaterThan(floor);
      for (const full of files) {
        const raw = fs.readFileSync(full, "utf8");
        if (ENDED_NOTE_STATUSES.filter((s) => raw.includes(s)).length === 0) continue;
        const file = path.relative(ROOT, full);
        for (const h of handTypedEndings(raw, file)) {
          const key = `${file} | ${h.kind} | ${h.words}`;
          found.set(key, (found.get(key) ?? 0) + 1);
        }
      }
    }
    const allowed = new Set(ALLOWED.map((a) => `${a.file} | ${a.kind} | ${a.words}`));
    expect([...found.keys()].filter((k) => !allowed.has(k)), "ask isEndedNoteStatus / ENDED_NOTE_STATUSES from @shared/notes/acquiredNoteStatus instead").toEqual([]);
    expect([...allowed].filter((k) => !found.has(k)), "no longer there: take it off ALLOWED").toEqual([]);
  });

  it("the readers of a bought note's status import it", () => {
    for (const file of READERS) {
      const code = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
      expect(code, file).toMatch(/import \{[^}]*\} from "(@shared|\.\.?)[^"]*acquiredNoteStatus"/);
      expect(code.match(/isEndedNoteStatus|ENDED_NOTE_STATUSES|OPEN_ACQUIRED_NOTE_STATUSES|isOpenAcquiredNoteStatus/g)?.length ?? 0, `${file} uses it`).toBeGreaterThan(1);
    }
  });

  it("every status is open or ended, and has a label", () => {
    expect([...OPEN_ACQUIRED_NOTE_STATUSES, ...ENDED_NOTE_STATUSES]).toEqual([...NOTE_STATUSES]);
    expect(new Set(NOTE_STATUSES).size).toBe(NOTE_STATUSES.length);
    expect(Object.keys(NOTE_STATUS_LABEL).sort()).toEqual([...NOTE_STATUSES].sort());
  });
});
