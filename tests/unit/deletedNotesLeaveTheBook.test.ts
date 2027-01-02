/**
 * A soft-deleted note leaves the book (founder ruling 2026-12-15, #1043
 * 7731655717).
 *
 * DELETE /api/notes/:id no longer removes the row: it stamps
 * notes.deleted_at, and the payment ledger that references the note survives
 * (payments.note_id is ON DELETE RESTRICT since migration 0330). That makes
 * every READ of `notes` a question: does it still see a deleted note? A read
 * that does shows the customer a note they deleted — in a list, a count, a
 * portfolio value, a payoff quote, an AI answer.
 *
 * The canonical predicate is `liveNote()` (server/storage/liveNotes.ts). This
 * gate reads EVERY non-test server source and finds every read of the notes
 * table in all four shapes it can take:
 *
 *   1. a query-builder chain `.from(N)` / `.innerJoin(N, …)` / `.leftJoin` /
 *      `.rightJoin` / `.fullJoin`, where N is the schema `notes` table under
 *      whatever local name it was bound to — a named import, an aliased import
 *      (`notes as notesTable`), a destructured dynamic import, or a namespace
 *      member (`schema.notes`);
 *   2. the relational API `db.query.notes.findMany` / `findFirst`;
 *   3. raw SQL in a template or string literal: `FROM notes [alias]` /
 *      `JOIN notes [alias]`.
 *
 * Shapes 1 and 2 are live only when the chain or the call carries a real
 * `liveNote()` call node; shape 3 only when the literal says
 * `<alias>.deleted_at IS NULL`. It is a parse, not a scan, so a comment that
 * mentions `liveNote()` never satisfies it and a comment that mentions
 * `.from(notes)` is never counted.
 *
 * A read that must see deleted notes is named in EXEMPT, by file and owning
 * function, with the exact number of sites and the reason. A register entry
 * that matches a different number of sites fails — so a new read inside an
 * exempt function is not silently exempt, and a stale entry is not silently
 * kept.
 */
import fs from "node:fs";
import ts from "typescript";
import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import { listServerSources, parseSource, rel, ownerFunctionName, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

type Kind = "from" | "innerJoin" | "leftJoin" | "rightJoin" | "fullJoin" | "query" | "sql";
interface Site {
  file: string;
  line: number;
  fn: string;
  kind: Kind;
  live: boolean;
}

const CHAIN_METHODS = new Set(["from", "innerJoin", "leftJoin", "rightJoin", "fullJoin"]);
const SCHEMA_MODULE = /^(@shared\/schema|(?:\.\.?\/)+(?:[\w-]+\/)*shared\/schema(?:\.ts)?)$/;
const SQL_NOTES = /\b(?:from|join)\s+"?notes"?(?:\s+(?:as\s+)?("?)([a-z_][\w]*)\1)?(?=[\s),;`"]|$)/gi;
const SQL_KEYWORDS = new Set(["where", "join", "inner", "left", "right", "full", "on", "group", "order", "limit", "union", "using", "cross", "natural", "for", "returning", "set"]);

function isSchemaImportCall(e: ts.Expression | undefined): boolean {
  if (!e) return false;
  if (ts.isAwaitExpression(e)) e = e.expression;
  return (
    ts.isCallExpression(e) &&
    e.expression.kind === ts.SyntaxKind.ImportKeyword &&
    e.arguments.length > 0 &&
    ts.isStringLiteral(e.arguments[0]) &&
    SCHEMA_MODULE.test(e.arguments[0].text)
  );
}

function containsLiveNoteCall(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "liveNote" && n.arguments.length === 0) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** The whole builder chain a `.from(...)` call belongs to: walk up while this node is the callee/object of the next link. */
function chainTop(n: ts.Node): ts.Node {
  let top = n;
  for (;;) {
    const p = top.parent;
    if (p && ts.isPropertyAccessExpression(p) && p.expression === top) top = p;
    else if (p && ts.isCallExpression(p) && p.expression === top) top = p;
    else if (p && (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p))) top = p;
    else return top;
  }
}

function sqlLiteralIsLive(text: string): { count: number; live: boolean } {
  let count = 0;
  let live = true;
  for (const m of text.matchAll(SQL_NOTES)) {
    count++;
    const alias = m[2] && !SQL_KEYWORDS.has(m[2].toLowerCase()) ? m[2] : "notes";
    const guard = new RegExp(`(?:^|[^\\w.])"?${alias}"?\\s*\\.\\s*"?deleted_at"?\\s+is\\s+null`, "i");
    if (!guard.test(text)) live = false;
  }
  return { count, live };
}

export function analyse(fileName: string, text: string): Site[] {
  const sf = parseSource(fileName, text);
  const names = new Set<string>();
  const namespaces = new Set<string>();

  const bind = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && SCHEMA_MODULE.test(n.moduleSpecifier.text) && n.importClause) {
      const b = n.importClause.namedBindings;
      if (b && ts.isNamedImports(b)) {
        for (const el of b.elements) if ((el.propertyName ?? el.name).text === "notes") names.add(el.name.text);
      }
      if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    }
    if (ts.isVariableDeclaration(n) && isSchemaImportCall(n.initializer)) {
      if (ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements) {
          const key = el.propertyName ?? el.name;
          if (ts.isIdentifier(key) && key.text === "notes" && ts.isIdentifier(el.name)) names.add(el.name.text);
        }
      } else if (ts.isIdentifier(n.name)) {
        namespaces.add(n.name.text);
      }
    }
    ts.forEachChild(n, bind);
  };
  bind(sf);

  const isNotesTable = (a: ts.Expression | undefined): boolean =>
    !!a &&
    ((ts.isIdentifier(a) && names.has(a.text)) ||
      (ts.isPropertyAccessExpression(a) && a.name.text === "notes" && ts.isIdentifier(a.expression) && namespaces.has(a.expression.text)));

  const sites: Site[] = [];
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const file = fileName;

  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      if (CHAIN_METHODS.has(method) && isNotesTable(n.arguments[0])) {
        sites.push({ file, line: at(n), fn: ownerFunctionName(n), kind: method as Kind, live: containsLiveNoteCall(chainTop(n)) });
      }
      const recv = n.expression.expression;
      if (
        (method === "findMany" || method === "findFirst") &&
        ts.isPropertyAccessExpression(recv) &&
        recv.name.text === "notes" &&
        ts.isPropertyAccessExpression(recv.expression) &&
        recv.expression.name.text === "query"
      ) {
        sites.push({ file, line: at(n), fn: ownerFunctionName(n), kind: "query", live: n.arguments.some(containsLiveNoteCall) });
      }
    }
    if (ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n) || ts.isStringLiteral(n)) {
      const { count, live } = sqlLiteralIsLive(n.getText(sf));
      for (let i = 0; i < count; i++) sites.push({ file, line: at(n), fn: ownerFunctionName(n), kind: "sql", live });
      if (ts.isTemplateExpression(n)) {
        // The literal text is already read whole; still descend into ${…}
        // holes, which can hold their own queries.
        for (const span of n.templateSpans) visit(span.expression);
      }
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return sites;
}

/**
 * Reads that must still see deleted notes — keyed `file#ownerFunction`, with
 * the exact number of sites in that function.
 */
const EXEMPT: Record<string, { sites: number; why: string }> = {
  "server/services/importExport.ts#loansAlreadyHere": {
    sites: 1,
    why: "Notes import: when the file names a loan deleted here, its delete time decides whether that loan already came back. Reads only deleted notes, and shows none.",
  },
  "server/services/notes/sellerFinanceCounter.ts#countSellerFinance": {
    sites: 2,
    why: "Dodd-Frank seller-finance counter: counts notes ORIGINATED in the window. A note deleted later was still originated, so it still counts toward the threshold.",
  },
  "server/routes-note-origination.ts#registerNoteOriginationRoutes": {
    sites: 1,
    why: "Threshold-release check mirrors the seller-finance counter's population (R8 / §8.1): originated notes count whether or not they were deleted since.",
  },
  "server/services/bookkeeping.ts#generateAnnualInterestReport": {
    sites: 1,
    why: "Payments joined to their note for the annual interest report: interest actually received on a since-deleted note was still received and is still reportable.",
  },
  "server/services/bookkeeping.ts#syncPaymentsToQbo": {
    sites: 1,
    why: "Payment ledger sync to the accounting system: the ledger survives a note delete by ruling, so its rows still sync.",
  },
  "server/services/borrower/notePaymentLink.ts#withdrawPaymentLinksOn": {
    sites: 1,
    why: "Turns off the payment links a lender sent, when they disconnect Stripe. A deleted note's link would take a card just the same.",
  },
  "server/services/borrower/portalPaymentPosting.ts#postServicedNoteAchReversal": {
    sites: 1,
    why: "Locks the note a returned bank debit was posted to. The bank took the money back whether or not the note was deleted since, as with a card refund.",
  },
  "server/services/borrower/portalPaymentPosting.ts#postServicedNoteCardRefundReversals": {
    sites: 1,
    why: "A card refund on money already posted must reverse against its note even if the note was deleted since — real money moved; the books must follow it.",
  },
  // 2026-12-21: the read moved with its body into the function an ACH return
  // and a hand-recorded reversal share. The hand reversal checks liveNote()
  // itself, before it gets here.
  "server/services/borrower/portalPaymentPosting.ts#reverseWholePayment": {
    sites: 1,
    why: "An ACH return on money already posted must reverse against its note even if the note was deleted since — real money moved; the books must follow it.",
  },
  "server/services/form1098Batch.ts#collectOriginatedCandidates": {
    sites: 1,
    why: "Form 1098 reports mortgage interest RECEIVED in the tax year: a note deleted after receiving interest still owes the borrower their 1098.",
  },
  "server/services/notes/borrowerTaxId.ts#recordBorrowerTaxId": {
    sites: 1,
    why: "The borrower's tax id for Form 1098: a deleted note that received interest is on the lender's 1098 list, so the tax id it is missing must be recordable.",
  },
  "server/services/dataPortability.ts#generateFullExport": {
    sites: 1,
    why: "Full data export: the org's data includes rows it has soft-deleted; an export that hides them is not a full export.",
  },
  "server/services/gdprService.ts#eraseLeadSubject": {
    sites: 1,
    why: "Privacy erasure must find every note naming the subject, deleted or not — a soft-deleted row still holds their personal data.",
  },
  "server/services/privacy/dsarActionGate.ts#borrowerNoteIds": {
    sites: 1,
    why: "DSAR action gate: a subject's notes include soft-deleted ones, which still hold their data and still gate the action.",
  },
  "server/services/privacy/dsarExporters.ts#loan_notes": {
    sites: 1,
    why: "DSAR export must disclose every row about the subject, including soft-deleted notes still held.",
  },
  // 2027-01-01: the purge locks the note's row before it looks for a debit clearing on it.
  "server/storage/noteRepo.ts#purgeSampleNote": {
    sites: 1,
    why: "Sample clear hard-deletes the sample note by its id, and one already soft-deleted must still be locked and purged.",
  },
  "server/storage/sampleBookReads.ts#notesOnParcels": {
    sites: 1,
    why: "Sample clear finds every note on a sample parcel so it can purge or keep it; a soft-deleted sample note must still be found and purged.",
  },
};

const FLOOR = {
  files: 1700, // measured 1,799 non-test server sources on 2026-12-17
  sites: 120, // measured 125
  chain: 115, // measured 121 (.from + joins)
  query: 1, // measured 1 (capitalMarkets)
  sql: 3, // measured 3 (agent / analytics org scans)
};

describe("a soft-deleted note leaves the book", () => {
  const files = listServerSources();
  const all = files.flatMap((f) => analyse(rel(f), fs.readFileSync(f, "utf8")));

  it("reads the whole server population, and finds every shape of notes read", () => {
    expect(files.length).toBeGreaterThanOrEqual(FLOOR.files);
    expect(all.length).toBeGreaterThanOrEqual(FLOOR.sites);
    expect(all.filter((s) => CHAIN_METHODS.has(s.kind)).length).toBeGreaterThanOrEqual(FLOOR.chain);
    expect(all.filter((s) => s.kind === "query").length).toBeGreaterThanOrEqual(FLOOR.query);
    expect(all.filter((s) => s.kind === "sql").length).toBeGreaterThanOrEqual(FLOOR.sql);
  });

  it("every read of notes applies liveNote() (or deleted_at IS NULL in raw SQL), unless named in EXEMPT", () => {
    const offenders = all
      .filter((s) => !s.live && !EXEMPT[`${s.file}#${s.fn}`])
      .map((s) => `${s.file}:${s.line} (${s.fn}, ${s.kind})`);
    expect(offenders, `reads that still see soft-deleted notes:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("every EXEMPT entry matches exactly the number of non-live sites it names (no stale, no silent growth)", () => {
    const counts = new Map<string, number>();
    for (const s of all) if (!s.live) counts.set(`${s.file}#${s.fn}`, (counts.get(`${s.file}#${s.fn}`) ?? 0) + 1);
    const mismatched = Object.entries(EXEMPT)
      .filter(([key, e]) => (counts.get(key) ?? 0) !== e.sites)
      .map(([key, e]) => `${key}: register says ${e.sites}, measured ${counts.get(key) ?? 0}`);
    expect(mismatched).toEqual([]);
    for (const e of Object.values(EXEMPT)) expect(e.why.length).toBeGreaterThan(20);
  });

  it("the canonical predicate is the one storage reads go through", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "server/storage/liveNotes.ts"), "utf8");
    expect(src).toMatch(/export const liveNote = \(\): SQL => isNull\(notes\.deletedAt\);/);
    const repo = all.filter((s) => s.file === "server/storage/noteRepo.ts");
    expect(repo.length).toBeGreaterThan(0);
  });
});

describe("canaries: the analyser sees each shape, and is fooled by none of the decoys", () => {
  const one = (src: string) => analyse("canary.ts", src);

  it("a plain .from(notes) read without liveNote() is counted and not live", () => {
    const s = one(`import { notes } from "@shared/schema";
      async function f() { return db.select().from(notes).where(eq(notes.id, 1)); }`);
    expect(s).toEqual([expect.objectContaining({ kind: "from", live: false, fn: "f" })]);
  });

  it("liveNote() in the where clause makes it live", () => {
    const s = one(`import { notes } from "@shared/schema";
      async function f() { return db.select().from(notes).where(and(eq(notes.id, 1), liveNote())).limit(1); }`);
    expect(s).toEqual([expect.objectContaining({ kind: "from", live: true })]);
  });

  it("an aliased import is the notes table", () => {
    const s = one(`import { deals, notes as notesTable } from "../shared/schema";
      const g = () => db.select().from(notesTable).where(eq(notesTable.id, 1));`);
    expect(s).toEqual([expect.objectContaining({ kind: "from", live: false, fn: "g" })]);
  });

  it("a destructured dynamic import, aliased, is the notes table", () => {
    const s = one(`async function h() { const { notes: n2 } = await import("../../shared/schema");
      return db.select().from(n2); }`);
    expect(s).toEqual([expect.objectContaining({ kind: "from", live: false })]);
  });

  it("a namespace import member is the notes table", () => {
    const s = one(`import * as schema from "@shared/schema";
      const k = () => db.select().from(schema.notes);`);
    expect(s).toEqual([expect.objectContaining({ kind: "from", live: false })]);
  });

  it("a join on notes is counted; liveNote() in its on-clause makes it live", () => {
    const bare = one(`import { notes, payments } from "@shared/schema";
      const j = () => db.select().from(payments).innerJoin(notes, eq(notes.id, payments.noteId));`);
    expect(bare).toEqual([expect.objectContaining({ kind: "innerJoin", live: false })]);
    const guarded = one(`import { notes, payments } from "@shared/schema";
      const j = () => db.select().from(payments).leftJoin(notes, and(eq(notes.id, payments.noteId), liveNote()));`);
    expect(guarded).toEqual([expect.objectContaining({ kind: "leftJoin", live: true })]);
  });

  it("the relational API is counted, live only with liveNote() in its argument", () => {
    expect(one(`const q = () => db.query.notes.findMany({ where: eq(notes.organizationId, 1) });`)).toEqual([
      expect.objectContaining({ kind: "query", live: false }),
    ]);
    expect(one(`const q = () => db.query.notes.findFirst({ where: and(eq(notes.id, 1), liveNote()) });`)).toEqual([
      expect.objectContaining({ kind: "query", live: true }),
    ]);
  });

  it("raw SQL needs deleted_at IS NULL on the notes alias itself, not on another table", () => {
    expect(one("const s = sql`SELECT COUNT(*) FROM notes n WHERE n.organization_id = 1 AND l.deleted_at IS NULL`;")).toEqual([
      expect.objectContaining({ kind: "sql", live: false }),
    ]);
    expect(one("const s = sql`SELECT COUNT(*) FROM notes n WHERE n.organization_id = 1 AND n.deleted_at IS NULL`;")).toEqual([
      expect.objectContaining({ kind: "sql", live: true }),
    ]);
    expect(one("const s = `SELECT * FROM notes WHERE id = $1`;")).toEqual([expect.objectContaining({ kind: "sql", live: false })]);
  });

  it("comments are never read: a commented liveNote() does not make a read live, a commented read is not counted", () => {
    const s = one(`import { notes } from "@shared/schema";
      // db.select().from(notes) — an old read
      const f = () => db.select().from(notes) /* liveNote() */ .where(eq(notes.id, 1));`);
    expect(s).toEqual([expect.objectContaining({ kind: "from", live: false })]);
  });

  it("a local named notes that is not the schema table is not counted", () => {
    expect(one(`const notes = [] as string[]; const f = () => thing.from(notes);`)).toEqual([]);
  });
});
