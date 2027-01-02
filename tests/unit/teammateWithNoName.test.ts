/**
 * A teammate with no name or email on their row reads as "Team member", never
 * as the id they sign in with.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
const ROOT = join(__dirname, "../..");

/** `a.displayName || … || something.userId`, in either spelling of "or else". */
function idsShownAsNames(source: string): string[] {
  const tree = ts.createSourceFile("a.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const orElse = [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken];
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && orElse.includes(node.operatorToken.kind) && /displayName/.test(node.left.getText(tree)) && /userId/i.test(node.right.getText(tree))) {
      found.push(node.getText(tree));
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [`${dir}/${e.name}`] : [],
  );

describe("a teammate with no name", () => {
  const files = sources("client/src").filter((f) => readFileSync(join(ROOT, f), "utf8").includes("displayName"));

  it("reads every screen that shows a name", () => {
    for (const f of ["pages/settings.tsx", "components/team-chat-panel.tsx", "components/conversation-tray.tsx"]) expect(files).toContain(`client/src/${f}`);
  });

  it("is never shown by their sign-in id", () => {
    expect(files.flatMap((f) => idsShownAsNames(readFileSync(join(ROOT, f), "utf8")).map((t) => `${f}: ${t}`))).toEqual([]);
  });

  it("the check sees either spelling", () => {
    expect(idsShownAsNames("const n = m.displayName || m.email || m.userId;")).toHaveLength(1);
    expect(idsShownAsNames("const n = m?.displayName ?? m?.email ?? userId.slice(0, 8);")).toHaveLength(1);
    expect(idsShownAsNames('const n = m.displayName || m.email || "Team member";')).toEqual([]);
  });
});
