/**
 * Every reader of the `payments` table counts a payment the same way.
 *
 * Note-money follow-ups, 2026-12-28. When a bank payment is returned, the
 * payment becomes `failed` and a negative row marked `completed` stays beside
 * it. A reader that asks for `completed` rows drops the payment and keeps the
 * negative row, so it takes the same money off twice. Thirteen did, and ten
 * more did not look at the status at all. The rule is now one function
 * (shared/notes/countedPayment.ts; in SQL, server/storage/countedPayments.ts).
 *
 * The population is a parse of every server source file:
 *   1. every query-builder read of the table (`.from` and the joins), under
 *      whatever name the file bound it to, including a dynamic import;
 *   2. every caller of the functions that hand out payment rows;
 *   3. `db.query.payments` and raw SQL over the table: there are none, and one
 *      that appears fails here;
 *   4. in the client, every file that loads the payment list.
 * Each uses the rule, or is named in a register with the reason it must not.
 * A register entry is exact: one read more or fewer under that name fails.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { ACH_RETURN_METHOD, isInstallmentReceived, paymentCounts } from "../../shared/notes/countedPayment";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const SCHEMA_MODULE = /^(@shared\/schema|(?:\.\.?\/)+(?:[\w-]+\/)*shared\/schema(?:\.ts)?)$/;
const CHAIN_METHODS = new Set(["from", "innerJoin", "leftJoin", "rightJoin", "fullJoin"]);
const SQL_RULES = new Set(["countedPayment", "installmentReceived"]);
const ROW_RULES = new Set(["paymentCounts", "isInstallmentReceived"]);
const ROW_READERS = new Set(["readAllPayments", "readNotePayments", "getPayments"]);
const RAW_SQL = /\b(?:from|join)\s+"?payments"?(?=[\s),;`"]|$)/i;

interface Site {
  key: string;
  line: number;
  counted: boolean;
}

const isFunction = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);

/** The route handler or function a reviewer would name: `GET /api/x`, `addCredits`. */
function unitOf(node: ts.Node): { name: string; body: ts.Node } {
  let unit: { name: string; body: ts.Node } | null = null;
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (!isFunction(n)) continue;
    const p = n.parent;
    let name: string | null = null;
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) name = n.name.getText();
    else if ((ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && ts.isIdentifier(p.name)) name = p.name.text;
    else if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && p.arguments[0] && ts.isStringLiteralLike(p.arguments[0]) && p.arguments[0].text.startsWith("/")) {
      return { name: `${p.expression.name.text.toUpperCase()} ${p.arguments[0].text}`, body: n };
    }
    if (name) unit = { name, body: n };
  }
  return unit ?? { name: "<module>", body: node.getSourceFile() };
}

function mentions(node: ts.Node, names: Set<string>): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(n) && names.has(n.text) && !ts.isImportSpecifier(n.parent)) found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function callsRule(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && SQL_RULES.has(n.expression.text)) found = true;
    else ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** The whole builder chain a `.from(...)` belongs to. */
function chainTop(n: ts.Node): ts.Node {
  let top = n;
  for (;;) {
    const p = top.parent;
    if ((ts.isPropertyAccessExpression(p) || ts.isCallExpression(p)) && p.expression === top) top = p;
    else if (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p)) top = p;
    else return top;
  }
}

function isSchemaImport(e: ts.Expression | undefined): boolean {
  const call = e && ts.isAwaitExpression(e) ? e.expression : e;
  return (
    !!call &&
    ts.isCallExpression(call) &&
    call.expression.kind === ts.SyntaxKind.ImportKeyword &&
    ts.isStringLiteral(call.arguments[0]) &&
    SCHEMA_MODULE.test(call.arguments[0].text)
  );
}

export function analyse(file: string, text: string): { reads: Site[]; rowReads: Site[]; unreadable: string[] } {
  const sf = parseSource(file, text);
  const names = new Set<string>();
  const namespaces = new Set<string>();
  const bind = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && SCHEMA_MODULE.test(n.moduleSpecifier.text)) {
      const b = n.importClause?.namedBindings;
      if (b && ts.isNamedImports(b)) for (const el of b.elements) if ((el.propertyName ?? el.name).text === "payments") names.add(el.name.text);
      if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    }
    if (ts.isVariableDeclaration(n) && isSchemaImport(n.initializer)) {
      if (ts.isIdentifier(n.name)) namespaces.add(n.name.text);
      else if (ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements) {
          const key = el.propertyName ?? el.name;
          if (ts.isIdentifier(key) && key.text === "payments" && ts.isIdentifier(el.name)) names.add(el.name.text);
        }
      }
    }
    ts.forEachChild(n, bind);
  };
  bind(sf);
  const isTable = (a: ts.Expression | undefined): boolean =>
    !!a &&
    ((ts.isIdentifier(a) && names.has(a.text)) ||
      (ts.isPropertyAccessExpression(a) && a.name.text === "payments" && ts.isIdentifier(a.expression) && namespaces.has(a.expression.text)));

  const reads: Site[] = [];
  const rowReads: Site[] = [];
  const unreadable: string[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const called = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
      if (CHAIN_METHODS.has(called) && ts.isPropertyAccessExpression(callee) && isTable(n.arguments[0])) {
        reads.push({ key: `${file} :: ${unitOf(n).name}`, line: lineOf(n), counted: callsRule(chainTop(n)) });
      }
      if (ROW_READERS.has(called)) {
        const unit = unitOf(n);
        rowReads.push({ key: `${file} :: ${unit.name}`, line: lineOf(n), counted: mentions(unit.body, ROW_RULES) });
      }
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === "payments" && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "query") {
      unreadable.push(`${file}:${lineOf(n)} db.query.payments`);
    }
    const literal = ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) ? n.text : "";
    if (literal && RAW_SQL.test(literal) && /\bselect\b|\bwhere\b|\bjoin\b/i.test(literal)) unreadable.push(`${file}:${lineOf(n)} raw SQL`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { reads, rowReads, unreadable };
}

/** Reads of the table that must not use the rule. `reads` is how many there are under that name. */
const TABLE_REGISTER: Record<string, { reads: number; why: string }> = {
  "server/routes-finance.ts :: POST /api/payments": { reads: 2, why: "a repeated request is answered with the row it already wrote" },
  "server/routes-onboarding.ts :: GET /checklist-status": { reads: 1, why: "asks whether any payment was ever recorded, not how much" },
  "server/services/borrower/notePaymentLink.ts :: recordedAlready": { reads: 1, why: "asks whether one card payment is already in the ledger, by its processor id" },
  "server/services/borrower/portalPaymentPosting.ts :: postServicedNoteAchReversal": { reads: 2, why: "the one payment being returned, by its id: once to lock its note, once for the row" },
  "server/services/borrower/portalPaymentPosting.ts :: postServicedNoteCardRefundReversals": { reads: 1, why: "what refunds and a lost dispute already took off this one payment, by its transaction id" },
  "server/services/borrower/portalPaymentPosting.ts :: postServicedNotePayment": { reads: 2, why: "the note's ledger, handed to openInstallmentCredit, which applies the rule; and a replay's own row" },
  "server/services/borrower/lostDispute.ts :: bookLostDispute": { reads: 2, why: "the one disputed payment, and the reversals already posted against it" },
  "server/services/borrower/portalPaymentPosting.ts :: postServicedNoteSettlement": { reads: 2, why: "the note's ledger, handed to openInstallmentCredit, which applies the rule; and a replay's own row" },
  "server/services/borrower/portalPaymentPosting.ts :: reverseHandRecordedPayment": { reads: 2, why: "finds the payment to take back and the rows posted after it" },
  "server/services/borrower/portalPaymentPosting.ts :: reverseWholePayment": { reads: 1, why: "the reversal row itself, by its transaction id" },
  "server/services/cashFlowForecaster.ts :: analyzePaymentHealth": { reads: 1, why: "failed payments are read as missed; the ones received go through isInstallmentReceived" },
  "server/services/connectDisputes.ts :: defaultFindPaymentBySessionId": { reads: 1, why: "the one disputed payment, by its processor id" },
  "server/services/connectDisputes.ts :: defaultListOpenDisputes": { reads: 1, why: "payments with an open dispute, whatever their status" },
  "server/services/form1098Batch.ts :: collectOriginatedCandidates": { reads: 1, why: "links each reversal to the year of its payment, so it needs every row; its own tests cover returns" },
  "server/services/lenderStripeNotices.ts :: onTheBook": { reads: 1, why: "asks whether one Stripe payment is already in the ledger, by its session id" },
  "server/services/migrationJobs.ts :: buildPaymentsCsv": { reads: 1, why: "the customer's export of every row, status included" },
  "server/services/noticeLeadScope.ts :: ofPayment": { reads: 1, why: "the note a payment belongs to, by the payment's id" },
  "server/services/notes/borrowerChange.ts :: leftOnNote": { reads: 1, why: "asks whether the borrower ever had a payment on the note, whatever its status, not how much" },
  "server/services/periodicStatements/index.ts :: hasPostedPaymentInCycle": { reads: 1, why: "asks whether anything was posted in the cycle; the statement's own figures come from the application rows" },
  "server/services/privacy/dsarExporters.ts :: loan_payments": { reads: 1, why: "a person's own data, every row and its status" },
  "server/storage/noteRepo.ts :: getPayments": { reads: 2, why: "hands out rows; its callers are judged below" },
  "server/storage/wholeBookReads.ts :: readAllPayments": { reads: 1, why: "hands out rows; its callers are judged below" },
  "server/storage/wholeBookReads.ts :: readNotePayments": { reads: 1, why: "hands out rows; its callers are judged below" },
  "server/webhookHandlers.ts :: processBorrowerPaymentRefund": { reads: 2, why: "the refunded payment, by its processor id" },
};

/** Callers handed whole payment rows that must not use the rule. */
const ROW_REGISTER: Record<string, { reads: number; why: string }> = {
  // 2027-01-01: tells the borrower when a payment has outgrown what autopay may take.
  "server/routes-borrower.ts :: paymentOverAuthorization": { reads: 1, why: "handed to debitOverAuthorizationCents, which reads it through openInstallmentCredit" },
  "server/routes-finance.ts :: GET /api/payments": { reads: 2, why: "the list itself, every row with its status; the client applies the rule before adding up" },
  "server/services/achAutopay.ts :: readNoteLedger": { reads: 1, why: "handed to openInstallmentCredit and paidTowardInstallmentCents, which apply the rule" },
  "server/services/borrower/portalView.ts :: borrowerAmountDueNow": { reads: 1, why: "the borrower's list, every row with its status; portalAmountDue applies the rule to the same rows" },
  "server/services/periodicStatements/index.ts :: computeStatementFields": { reads: 1, why: "handed to openInstallmentCredit, which applies the rule" },
};

const population = (() => {
  const files = listServerSources();
  const all = files.map((f) => analyse(rel(f), fs.readFileSync(f, "utf8")));
  return {
    files: files.length,
    reads: all.flatMap((a) => a.reads),
    rowReads: all.flatMap((a) => a.rowReads),
    unreadable: all.flatMap((a) => a.unreadable),
  };
})();

function exceptions(sites: Site[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of sites) if (!s.counted) out[s.key] = (out[s.key] ?? 0) + 1;
  return out;
}
const counts = (register: Record<string, { reads: number }>) => Object.fromEntries(Object.entries(register).map(([k, v]) => [k, v.reads]));

describe("every read of the payments table counts by the one rule, or says why not", () => {
  it("query-builder reads", () => {
    expect(exceptions(population.reads)).toEqual(counts(TABLE_REGISTER));
  });

  it("callers handed whole payment rows", () => {
    expect(exceptions(population.rowReads)).toEqual(counts(ROW_REGISTER));
  });

  it("no relational or raw-SQL read, which this gate could not judge", () => {
    expect(population.unreadable).toEqual([]);
  });

  it("every register entry gives a reason", () => {
    for (const [key, entry] of Object.entries({ ...TABLE_REGISTER, ...ROW_REGISTER })) expect(entry.why.length, key).toBeGreaterThan(20);
  });

  it("the population is not empty: files parsed, reads found, and most of them counted", () => {
    expect(population.files).toBeGreaterThan(900);
    expect(population.reads.length).toBeGreaterThanOrEqual(45);
    expect(population.reads.filter((r) => r.counted).length).toBeGreaterThanOrEqual(25);
    expect(population.rowReads.filter((r) => r.counted).length).toBeGreaterThanOrEqual(6);
  });
});

describe("the client's payment lists", () => {
  const files = (() => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
      }
    };
    walk(path.join(REPO_ROOT, "client/src"));
    return out;
  })();

  /** Loads the list: calls the hook, or types a query as Payment[]. */
  function loadsPayments(sf: ts.SourceFile): boolean {
    let found = false;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        if (n.expression.text === "usePayments") found = true;
        if (n.expression.text === "useQuery" && n.typeArguments?.[0]?.getText(sf) === "Payment[]") found = true;
      }
      if (!found) ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }

  it("each file that adds one up uses the rule; the hook only fetches it", () => {
    const loading = files
      .map((f) => ({ f: rel(f), sf: ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX) }))
      .filter(({ sf }) => loadsPayments(sf));
    expect(loading.map((x) => [x.f, mentions(x.sf, ROW_RULES)])).toEqual([
      ["client/src/components/finance/FinanceBook.tsx", true],
      ["client/src/hooks/use-payments.ts", false],
      ["client/src/pages/finance.tsx", true],
    ]);
  });
});

describe("the gate reads each shape it relies on", () => {
  const read = (body: string, head = 'import { payments } from "@shared/schema";') => analyse("server/x.ts", `${head}\n${body}`);

  it.each([
    ["a named import", 'import { payments } from "@shared/schema";', "payments"],
    ["an aliased import", 'import { payments as p } from "../shared/schema";', "p"],
    ["a namespace import", 'import * as schema from "@shared/schema";', "schema.payments"],
    ["a dynamic import", "", "payments"],
  ])("%s", (shape, head, table) => {
    const dynamic = shape === "a dynamic import" ? 'const { payments } = await import("@shared/schema");' : "";
    const bare = read(`async function f() { ${dynamic} return db.select().from(${table}).where(eq(${table}.status, "completed")); }`, head);
    expect(bare.reads).toEqual([{ key: "server/x.ts :: f", line: 2, counted: false }]);
    const counted = read(`async function f() { ${dynamic} return db.select().from(${table}).where(and(a, countedPayment())); }`, head);
    expect(counted.reads.map((r) => r.counted)).toEqual([true]);
  });

  it("a join, a route handler by its path, and a comment naming the rule", () => {
    const { reads } = read(
      'export function registerX(app) { app.get("/api/x", async (req, res) => { /* countedPayment() */ await db.select().from(notes).leftJoin(payments, on); }); }',
    );
    expect(reads).toEqual([{ key: "server/x.ts :: GET /api/x", line: 2, counted: false }]);
  });

  it("rows filtered by hand are caught, rows filtered by the rule are not", () => {
    expect(read('async function f() { return (await readNotePayments(1, 2)).filter((p) => p.status === "completed"); }').rowReads[0].counted).toBe(false);
    expect(read("async function f() { return (await readNotePayments(1, 2)).filter(paymentCounts); }").rowReads[0].counted).toBe(true);
  });

  it("a relational read and raw SQL are reported", () => {
    expect(read("async function f() { await db.query.payments.findMany(); await db.execute(sql`SELECT sum(amount) FROM payments WHERE x = ${y}`); }").unreadable).toHaveLength(2);
  });
});

describe("the rule", () => {
  const row = (status: string, paymentMethod: string | null, amount = "100.00", transactionId: string | null = null) => ({ status, paymentMethod, amount, transactionId });

  it("counts what the lender has", () => {
    expect(paymentCounts(row("completed", "card"))).toBe(true);
    expect(paymentCounts(row("completed", null))).toBe(true);
    // A card refund leaves its payment completed, so both rows count and net.
    expect(paymentCounts(row("completed", "card_refund", "-100.00"))).toBe(true);
    // A returned bank payment is `failed`, so its negative row must not count.
    expect(paymentCounts(row("completed", ACH_RETURN_METHOD, "-100.00"))).toBe(false);
    for (const status of ["failed", "reversed", "pending"]) expect(paymentCounts(row(status, "ach"))).toBe(false);
  });

  it("an installment received is money in, and not extra principal", () => {
    expect(isInstallmentReceived(row("completed", "ach"))).toBe(true);
    expect(isInstallmentReceived(row("completed", "card_refund", "-100.00"))).toBe(false);
    expect(isInstallmentReceived(row("completed", "check", "100.00", "op:7:extra-principal:abc"))).toBe(false);
  });
});
