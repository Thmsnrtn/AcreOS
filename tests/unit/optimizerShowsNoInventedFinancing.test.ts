/**
 * Finance → Optimizer shows no capital stack it did not compute (risk-money
 * audit M11, #1099).
 *
 * The "Capital Stack" tab drew "Equity / Mezzanine / Senior Debt layers for
 * your portfolio financing" at 30% / 15% / 55%. Those were literals — nothing
 * the customer entered or owns — and the footnote's "Adjust in settings"
 * pointed at a setting that does not exist. A placeholder presented as the
 * customer's own financing, on a money surface. Nothing in the product records
 * an org's capital stack, so the tab is gone rather than re-wired.
 *
 * Read from the page's JSX with the TypeScript compiler (comments are never
 * visited): no tab, no layer labels rendered as figures.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const FILE = path.resolve(__dirname, "../../client/src/pages/portfolio-optimizer.tsx");

function rendered() {
  const sf = ts.createSourceFile(FILE, fs.readFileSync(FILE, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const texts: string[] = [];
  const tabs: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n)) texts.push(n.getText(sf).trim());
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) texts.push(n.text);
    if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && n.tagName.getText(sf) === "TabsTrigger") {
      for (const a of n.attributes.properties) {
        if (ts.isJsxAttribute(a) && a.name.getText(sf) === "value" && a.initializer && ts.isStringLiteral(a.initializer)) tabs.push(a.initializer.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { texts: texts.filter(Boolean), tabs };
}

describe("the optimizer invents no financing (risk-money audit M11)", () => {
  const { texts, tabs } = rendered();

  it("reads the page: its tabs are found", () => {
    expect(tabs).toContain("monte-carlo");
    expect(tabs.length).toBeGreaterThanOrEqual(3);
  });

  it("has no capital-stack tab and renders no capital-stack layers", () => {
    expect(tabs).not.toContain("capital-stack");
    expect(texts.filter((t) => /capital stack|mezzanine|senior debt|portfolio financing/i.test(t))).toEqual([]);
  });

  // 2026-12-30: each of these rested on a growth, risk, liquidity or cash flow
  // figure typed into the code, the same for every property.
  it("shows no tab or figure worked out from a made-up input", () => {
    expect(tabs).toEqual(["monte-carlo", "diversification", "stress-test", "attribution", "comparison"]);
    expect(texts.length).toBeGreaterThan(100);
    const made = /sharpe|calmar|drawdown|value at risk|shortfall|probability of loss|efficient frontier|liquidity|appreciation|cash flow\/yr|annual cash flow|refinance/i;
    expect(texts.filter((t) => made.test(t))).toEqual([]);
  });

  it("calls only the routes that exist", () => {
    const paths = [...new Set(texts.filter((t) => t.startsWith("/api/")))].sort();
    expect(paths).toEqual(["diversification", "metrics", "simulate", "simulations"].map((p) => `/api/portfolio-optimizer/${p}`));
  });
});
