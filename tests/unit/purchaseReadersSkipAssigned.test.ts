/**
 * Every report that counts a closed purchase leaves out the ones assigned away.
 *
 * A wholesale assignment closes the deal, but the buyer took title. Two reports
 * used to count it as land bought, each from its own query. The rule is one
 * function (`server/storage/assignedAway.ts`), so the way this comes back is a
 * reader that never asks it.
 *
 * The population is every server or shared file that tests a deal's type
 * against "acquisition" in code: as a comparison, in SQL text, or through
 * `eq(deals.type, …)`. Each is either a reader that treats the deal as land
 * bought, and then calls the rule, or is listed with what it does instead. A
 * new file in the population fails until somebody decides which it is.
 *
 * What it does not see: a query that groups deals by type without naming one,
 * and whether a caller applies the answer correctly. The real-database cases in
 * assignedIsNotBought and closingsTold hold the figures themselves.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** Counts, costs or moves a parcel as land bought, so it asks whether the deal was assigned. */
const ASKS_THE_RULE: string[] = [
  "server/services/growth/customerOutcome.ts",
  "server/services/multiVerticalPnL.ts",
  "server/services/portfolioPnl.ts",
  "server/storage/assignmentFees.ts",
  "server/storage/closedSales.ts", // 2026-12-31: the average purchase price
  "server/storage/salesBook.ts",
  "server/storage/dealRepo.ts",
  "server/storage/parcelAtClose.ts",
  "server/storage/saleAtClose.ts",
];

/** Names the type for another reason. The reason is the review. */
const NOT_A_PURCHASE: Record<string, string> = {
  "server/services/contracts/contractAssembly.ts": "Refuses a purchase agreement on a deal that is not an acquisition.",
  "server/services/dealAggregates.ts": "Counts deals of each type at any stage for the pipeline header.",
  "server/services/dealPatternCloning.ts": "A margin only where the parcel carries both a purchase price and a sale price; an assigned contract fills neither.",
  "server/services/wholesale/buyBoxTriage.ts": "Reads the latest offer on a parcel, at any stage.",
  "server/services/wholesale/disposition.ts": "Reads the contract price a wholesaler marks up, before anybody takes title.",
  "server/services/wholesale/sellerFollowUps.ts": "Loads one deal to follow up with its seller.",
  "server/storage/paxBookContext.ts": "Counts deals of each type at any stage for the assistant's summary.",
  "shared/outcomes/customerOutcome.ts": "Folds rows its server reader loaded; `assignedAway` is a required field of each, and it leaves those out.",
  "shared/outcomes/projectPnl.ts": "Takes the same rows from the same reader for the closing costs on them, and leaves the assigned ones out.",
};

// 2026-12-28: `readAssignmentFees` asks the rule and answers `priceNotCounted`.
const RULE = /^(dealsAssignedAway|contractWasAssignedAway|readAssignmentFees)$/;

/** Does this source test a deal type against "acquisition"? Parsed, so a comment never counts. */
function readsAcquisitions(sf: ts.SourceFile): boolean {
  let found = false;
  const isWord = (n: ts.Node) => ts.isStringLiteralLike(n) && n.text === "acquisition";
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isBinaryExpression(n) && (isWord(n.left) || isWord(n.right))) {
      const other = isWord(n.left) ? n.right : n.left;
      const k = n.operatorToken.kind;
      const compares = k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken
        || k === ts.SyntaxKind.ExclamationEqualsEqualsToken || k === ts.SyntaxKind.ExclamationEqualsToken;
      if (compares && /\b(type|dealType)\b/.test(other.getText(sf))) found = true;
    }
    if (ts.isCallExpression(n) && /^(eq|ne|inArray|notInArray)$/.test(n.expression.getText(sf)) && n.arguments.length === 2
      && /\bdeals\.type$/i.test(n.arguments[0].getText(sf)) && /["'`]acquisition["'`]/.test(n.arguments[1].getText(sf))) found = true;
    if (ts.isTemplateLiteral(n) && /'acquisition'/.test(n.getText(sf))) found = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function callsTheRule(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && RULE.test(n.expression.text)) found = true;
    if (!found) ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

const files = [...listServerSources(), ...listServerSources(path.join(REPO_ROOT, "shared"))];
const read = files.map((f) => ({ file: rel(f), text: fs.readFileSync(f, "utf8") }))
  .filter(({ text }) => text.includes("acquisition"))
  .map(({ file, text }) => ({ file, sf: parseSource(file, text) }));
const population = read.filter(({ sf }) => readsAcquisitions(sf)).map(({ file }) => file).sort();

describe("closed purchases are counted without the ones assigned away", () => {
  it("reads the whole server and shared tree", () => {
    expect(files.length).toBeGreaterThan(1_500);
    expect(population.length).toBeGreaterThanOrEqual(ASKS_THE_RULE.length + Object.keys(NOT_A_PURCHASE).length);
  });

  it("every reader of acquisition deals is classified, and nothing listed has gone", () => {
    expect(population).toEqual([...ASKS_THE_RULE, ...Object.keys(NOT_A_PURCHASE)].sort());
  });

  it("every one that treats the deal as land bought asks the shared rule", () => {
    const silent = ASKS_THE_RULE.filter((f) => !callsTheRule(read.find((r) => r.file === f)!.sf));
    expect(silent).toEqual([]);
  });

  it.each([
    ["a comparison", `const n = rows.filter((d) => d.type === "acquisition").length;`],
    ["a comparison the other way round", `if ("acquisition" !== deal.type) skip();`],
    ["a drizzle filter", `db.select().from(deals).where(eq(deals.type, "acquisition"));`],
    ["a list of types", `where(inArray(deals.type, ["acquisition"]));`],
    ["SQL text", "const c = sql`CASE WHEN ${deals.type} = 'acquisition' THEN 1 END`;"],
  ])("sees %s", (_name, code) => {
    expect(readsAcquisitions(parseSource("canary.ts", code))).toBe(true);
  });

  it("does not see a comment, or take one for a call to the rule", () => {
    expect(readsAcquisitions(parseSource("canary.ts", `// type === "acquisition"\nconst x = "acquisition";`))).toBe(false);
    expect(callsTheRule(parseSource("canary.ts", `// dealsAssignedAway(org, rows)\nimport { dealsAssignedAway } from "./x";`))).toBe(false);
  });
});
