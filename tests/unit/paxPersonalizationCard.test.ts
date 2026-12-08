/**
 * Settings → Pax: the personalization card is the consent surface the desk
 * spec requires before a user's Pax context reaches a prompt
 * (`p13-slice1-spec-2026-12.md` §5). This pins, on the parse:
 *
 *   - it is RENDERED on the Settings → Pax page (not built-but-unwired);
 *   - it talks to the four routes that exist, and those routes are mounted;
 *   - its copy discloses the use before entry, keeps pause and delete
 *     distinct, and never claims more than the system does — in particular it
 *     never says Pax "forgets", because pausing or deleting these answers
 *     does not touch what Pax remembers from conversations (§5.4).
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const CARD = path.join(ROOT, "client/src/components/settings/PaxPersonalizationCard.tsx");
const PAGE = path.join(ROOT, "client/src/pages/settings/pax-controls.tsx");
const ROUTES = path.join(ROOT, "server/routes-pax-context.ts");

const parse = (f: string) =>
  ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

function walk(n: ts.Node, visit: (n: ts.Node) => void) {
  visit(n);
  ts.forEachChild(n, (c) => walk(c, visit));
}

/** The string values of an exported `const NAME = { … } as const`. */
function constObject(sf: ts.SourceFile, name: string): Record<string, string> {
  const out: Record<string, string> = {};
  walk(sf, (n) => {
    if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || n.name.text !== name || !n.initializer) return;
    let init: ts.Expression = n.initializer;
    if (ts.isAsExpression(init)) init = init.expression;
    if (!ts.isObjectLiteralExpression(init)) return;
    for (const p of init.properties) {
      if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isStringLiteralLike(p.initializer)) out[p.name.text] = p.initializer.text;
    }
  });
  return out;
}

const card = parse(CARD);
const page = parse(PAGE);

describe("Settings → Pax personalization card (P-13 slice 1b)", () => {
  it("is rendered on the Settings → Pax page", () => {
    const rendered: string[] = [];
    walk(page, (n) => {
      if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && ts.isIdentifier(n.tagName)) rendered.push(n.tagName.text);
    });
    expect(rendered).toContain("PaxPersonalizationCard");
    expect(rendered).toContain("PaxLanguageCard"); // vacuity: the walk does see the page's cards
  });

  it("talks only to the four pax-context routes, and every one of them is mounted", () => {
    const base = (() => {
      let v = "";
      walk(card, (n) => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "PAX_CONTEXT_URL" && n.initializer && ts.isStringLiteral(n.initializer)) v = n.initializer.text;
      });
      return v;
    })();
    expect(base).toBe("/api/onboarding/pax-context");

    const calls: string[] = [];
    walk(card, (n) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "apiRequest") {
        const [m, u] = n.arguments;
        calls.push(`${m && ts.isStringLiteral(m) ? m.text : "?"} ${u ? u.getText(card) : "?"}`);
      }
    });
    expect(calls.sort()).toEqual(
      ["DELETE PAX_CONTEXT_URL", "POST PAX_CONTEXT_URL", "POST `${PAX_CONTEXT_URL}/opt-out`"].sort(),
    );

    const routes = fs.readFileSync(ROUTES, "utf8");
    for (const [m, p] of [
      ["get", base],
      ["post", base],
      ["post", `${base}/opt-out`],
      ["delete", base],
    ]) {
      expect(routes, `${m.toUpperCase()} ${p}`).toContain(`app.${m}(\n    "${p}",`);
    }
    expect(fs.readFileSync(path.join(ROOT, "server/routes.ts"), "utf8")).toMatch(/^\s*registerPaxContextRoutes\(app\);/m);
  });

  it("discloses the use before entry, keeps pause and delete distinct, and never claims Pax forgets", () => {
    const copy = constObject(card, "PAX_PERSONALIZATION_COPY");
    expect(Object.keys(copy).length).toBeGreaterThan(10);
    expect(copy.intro).toMatch(/Pax uses these answers to tailor its replies/);
    expect(copy.intro).toMatch(/pause or delete/);
    expect(copy.statusOff).toMatch(/kept so you can turn them back on/);
    expect(copy.deleteBody).toMatch(/removes them from your account/);
    expect(copy.memoryNote).toMatch(/separate from anything Pax remembers/);
    const all = Object.values(copy).join(" ").toLowerCase();
    for (const overclaim of ["forget", "erase everything", "never stored", "permanently forgotten", "anonymous"]) {
      expect(all, overclaim).not.toContain(overclaim);
    }
  });
});
