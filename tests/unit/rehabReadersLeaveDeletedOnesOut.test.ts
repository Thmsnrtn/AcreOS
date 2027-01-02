/**
 * Every server read of the rehab projects says which ones it means.
 *
 * A deleted project keeps its row (server/storage/liveRehabs.ts says why), and
 * a project whose property was deleted is not one the person has any more. So a
 * read goes through `liveRehab()` or `currentRehab()`, or is listed here with
 * the reason it must see the deleted ones too.
 *
 * Two reads are handed the table and are not seen here: `assertEntityBelongsToOrg`
 * (server/utils/orgScope.ts), which leaves deleted projects out, and the lead a
 * notice is about (server/services/noticeLeadScope.ts), which must not.
 *
 * The parser never visits a comment, so neither the rule nor a file's own
 * notes can read as one. What the reads then answer is proved against the real
 * database in rehabAfterDelete.realdb.test.ts.
 */
import fs from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { enclosingFunctionName, listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** The reads that must see a deleted project, by the function or route they are in. */
const MUST_SEE_ALL: Record<string, string> = {
  "server/routes-contractors.ts registerContractorRoutes": "a payment already made keeps the name of the project it was for",
  "server/storage/sampleSeedRepo.ts getRehabs": "the sample seeder must not start a second project where one's row still is",
};
const RULE = /^(liveRehab|currentRehab|currentRehabAs)$/;
const RAW_READ = /\b(?:from|join)\s+"?rehabs\b/i;

/** The whole query a node is in: the outermost call chain or template around it. */
function queryAround(node: ts.Node): ts.Node {
  let at = node;
  while (at.parent && !ts.isStatement(at.parent) && !ts.isVariableDeclaration(at.parent) && !ts.isFunctionLike(at.parent)) at = at.parent;
  return at;
}
const names = (node: ts.Node, test: (text: string) => boolean): boolean =>
  (ts.isIdentifier(node) && test(node.text)) || (ts.forEachChild(node, (c) => names(c, test)) ?? false);

/** Each read of the table in this source, and whether it says which projects it means. */
export function rehabReads(sf: ts.SourceFile): Array<{ where: string; ruled: boolean }> {
  const found: Array<{ where: string; ruled: boolean }> = [];
  const visit = (node: ts.Node): void => {
    const builder = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && /^(from|(inner|left|right|full)Join)$/.test(node.expression.name.text)
      && node.arguments.length > 0 && names(node.arguments[0], (t) => t === "rehabs") && !ts.isCallExpression(node.arguments[0]);
    const raw = ts.isTemplateExpression(node)
      && RAW_READ.test(node.head.text + node.templateSpans.map((x) => (ts.isIdentifier(x.expression) ? x.expression.text : "$") + x.literal.text).join(""));
    const plain = ts.isNoSubstitutionTemplateLiteral(node) && RAW_READ.test(node.text);
    if (builder || raw || plain) found.push({ where: [rel(sf.fileName), enclosingFunctionName(node)].filter((x) => x && !x.startsWith("<")).join(" "), ruled: names(queryAround(node), (t) => RULE.test(t)) });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}
const source = (text: string) => ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
const ruled = (text: string) => rehabReads(source(text)).map((r) => r.ruled);

describe("the reads of the rehab projects", () => {
  const reads = listServerSources().filter((f) => !f.endsWith("liveRehabs.ts")).flatMap((f) => rehabReads(parseSource(f, fs.readFileSync(f, "utf8"))));

  it("finds them (31 on 2027-01-02)", () => {
    expect(reads.length).toBeGreaterThanOrEqual(30);
    for (const file of ["server/routes-rehabs.ts", "server/ai/flipTools.ts", "server/storage/rehabCosts.ts", "server/storage/deleteDeals.ts", "server/routes-flip-analyzer.ts", "server/routes-flip-decision.ts"]) {
      expect(reads.some((r) => r.where.startsWith(file)), file).toBe(true);
    }
  });

  it("each says which projects it means, or is listed with its reason", () => {
    expect([...new Set(reads.filter((r) => !r.ruled && !(r.where in MUST_SEE_ALL)).map((r) => r.where))]).toEqual([]);
  });

  it("nothing is listed that no longer needs to be", () => {
    for (const where of Object.keys(MUST_SEE_ALL)) expect(reads.some((r) => !r.ruled && r.where === where), where).toBe(true);
  });

  it("sees every shape a read takes, and only the rule inside that query counts", () => {
    expect(ruled("await db.select().from(rehabs).where(eq(rehabs.organizationId, o));")).toEqual([false]);
    expect(ruled("const [r] = await db.select().from(schema.rehabs).where(and(a, liveRehab()));")).toEqual([true]);
    expect(ruled("const a = db.select().from(x).innerJoin(rehabs, eq(a, b)); const b = liveRehab();")).toEqual([false]);
    expect(ruled("db.execute(sql`SELECT 1 FROM rehabs WHERE organization_id = ${o}`);")).toEqual([false]);
    expect(ruled("db.execute(sql`SELECT 1 FROM ${rehabs} WHERE ${currentRehab(o)}`);")).toEqual([true]);
    expect(ruled("db.execute(sql`SELECT 1 FROM x JOIN rehabs r ON r.id = x.id`);")).toEqual([false]);
    expect(ruled("// FROM rehabs, db.select().from(rehabs)\nconst x = `SELECT 1 FROM rehab_line_items`;")).toEqual([]);
  });
});
