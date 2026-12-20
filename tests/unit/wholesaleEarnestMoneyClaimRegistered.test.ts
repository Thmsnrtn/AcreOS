/**
 * Bar (g), residential_wholesaler, claims pass W-2: "The Deals door runs your
 * assignment pipeline — contract to buyer blast to assignment fee, with
 * earnest money and state rules a click away."
 *
 * The 2026-12-20 check found one part false: nothing behind the Deals door
 * linked earnest money (only the businessTypeOnly Wholesale module and a Today
 * card did). The deal's assignment panel now links the deal's own earnest
 * money, and the tracker opens filtered to that deal.
 *
 * As with T-2, the claim is verified against the W-2 source ALONE (the truth
 * engine otherwise credits tokens to the first source holding them), and each
 * location the source names is checked against the code that renders it.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { verifyClaim } from "../../server/services/truth-engine";
import { dealIdFromSearch, earnestMoneyHrefForDeal } from "../../client/src/lib/earnest-money-deal";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const AUDIT = "scripts/audit-public-claims.ts";
const SURFACE = "client/src/data/onboarding-verticals-data.ts";
const ANCHOR = "with earnest money and state rules a click away";
const DEAL = "client/src/components/deal-detail-content.tsx";
const PANEL = "client/src/components/deals/AssignmentPanel.tsx";
const EMD = "client/src/pages/earnest-money.tsx";
const CAMPAIGNS = "client/src/pages/campaigns.tsx";

/** Every string a file renders: literals and template pieces, whitespace-normalised. */
function literals(rel: string): string[] {
  const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, kind);
  const out: string[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) {
      out.push(n.head.text);
      for (const s of n.templateSpans) out.push(s.literal.text);
    } else if (ts.isJsxText(n)) out.push(n.text);
    ts.forEachChild(n, walk);
  });
  return out.map((l) => l.replace(/\s+/g, " "));
}

/** The register, read by parse: CLAIMS entries and buildSources() entries, as property maps. */
function register(): { claims: Record<string, string>[]; sources: Record<string, string>[] } {
  const sf = ts.createSourceFile(AUDIT, read(AUDIT), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const props = (o: ts.ObjectLiteralExpression) => {
    const m: Record<string, string> = {};
    for (const p of o.properties) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
      const v = p.initializer;
      if (ts.isStringLiteralLike(v)) m[p.name.text] = v.text;
    }
    return m;
  };
  const claims: Record<string, string>[] = [];
  const sources: Record<string, string>[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isVariableDeclaration(n) && n.name.getText() === "CLAIMS" && n.initializer && ts.isArrayLiteralExpression(n.initializer)) {
      for (const e of n.initializer.elements) if (ts.isObjectLiteralExpression(e)) claims.push(props(e));
    }
    if (ts.isFunctionDeclaration(n) && n.name?.text === "buildSources") {
      n.forEachChild(function inner(m): void {
        if (ts.isObjectLiteralExpression(m) && m.properties.some((p) => p.name?.getText() === "ref")) sources.push(props(m));
        ts.forEachChild(m, inner);
      });
    }
    ts.forEachChild(n, walk);
  });
  return { claims, sources };
}

/** The JSX elements named `tag` in a file, with their attribute text, read by parse. */
function jsxElements(rel: string, tag: string): Array<{ attrs: string; node: ts.Node }> {
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ attrs: string; node: ts.Node }> = [];
  sf.forEachChild(function walk(n): void {
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText() === tag) {
      out.push({ attrs: n.attributes.getText(), node: n });
    }
    ts.forEachChild(n, walk);
  });
  return out;
}

/** True when `node` sits inside a <TabsContent value="documents"> element. */
function insideDocumentsTab(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isJsxElement(p) && p.openingElement.tagName.getText() === "TabsContent" && /value="documents"/.test(p.openingElement.attributes.getText())) return true;
  }
  return false;
}

describe("residential_wholesaler (g) W-2 is a register line", () => {
  const { claims, sources } = register();
  const entry = claims.find((c) => c.anchor === ANCHOR);
  const w2 = sources.filter((s) => /\bW-2\b/.test(s.name ?? ""));

  it("the register parses (vacuity)", () => {
    expect(claims.length).toBeGreaterThan(25);
    expect(sources.length).toBeGreaterThan(25);
  });

  it("the line is registered as in-app copy, and the onboarding finish step renders its anchor", () => {
    expect(entry, "no register line carries this anchor").toBeDefined();
    expect(entry!.surface).toBe("inapp");
    expect(literals(SURFACE).some((l) => l.includes(ANCHOR)), `anchor not rendered by ${SURFACE}`).toBe(true);
  });

  it("exactly one W-2 source backs it, and every file it cites exists", () => {
    expect(w2.length).toBe(1);
    const files = w2[0].ref.match(/[\w./-]+\.(?:ts|tsx)\b/g) ?? [];
    expect(files.length, "the W-2 source cites no file").toBeGreaterThanOrEqual(6);
    for (const f of files) expect(existsSync(path.join(ROOT, f)), `cites missing ${f}`).toBe(true);
  });

  it("the claim verifies against the W-2 source ALONE, not on borrowed tokens", async () => {
    const r = await verifyClaim(entry!.claim, [{ name: w2[0].name, ref: w2[0].ref, content: w2[0].content }]);
    expect(r.unmatchedTokens).toEqual([]);
    expect(r.verified).toBe(true);
  });
});

describe("residential_wholesaler (g) W-2: each place the source names is where the code puts it", () => {
  it("the deal's Docs tab renders the assignment panel", () => {
    const panels = jsxElements(DEAL, "AssignmentPanel");
    expect(panels.length).toBe(1);
    expect(insideDocumentsTab(panels[0].node), "AssignmentPanel is not inside the deal's documents tab").toBe(true);
  });

  it("the assignment panel links THIS deal's earnest money, through the one href builder", () => {
    const links = jsxElements(PANEL, "Link").filter((l) => /link-deal-earnest-money/.test(l.attrs));
    expect(links.length).toBe(1);
    expect(links[0].attrs).toMatch(/href=\{earnestMoneyHrefForDeal\(dealId\)\}/);
  });

  it("the href and the page agree on the parameter, and junk is refused", () => {
    expect(dealIdFromSearch(earnestMoneyHrefForDeal(42).split("?")[1])).toBe(42);
    for (const bad of ["", "dealId=", "dealId=0", "dealId=-3", "dealId=4.5", "dealId=abc", "dealId=1e3", "dealId=99999999999999999999"]) {
      expect(dealIdFromSearch(bad), bad).toBeNull();
    }
  });

  it("the tracker reads the parameter, filters to the deal, and pre-fills the deal on a new deposit", () => {
    const page = stripComments(read(EMD));
    expect(page).toMatch(/const forDealId = dealIdFromSearch\(useSearch\(\)\)/);
    expect(page).toMatch(/if \(forDealId !== null\) holds = holds\.filter\(\(h\) => h\.dealId === forDealId\)/);
    expect(page).toMatch(/<RecordEmdDialog[^>]*defaultDealId=\{forDealId\}/);
    expect(page).toMatch(/useState\(defaultDealId !== null \? String\(defaultDealId\) : ""\)/);
  });

  it("the state rule shows on the panel when an assignment is recorded", () => {
    expect(jsxElements(PANEL, "AssignmentStateRuleBanner").length).toBeGreaterThanOrEqual(1);
  });

  it("buyer blasts are a tab of Outreach (/campaigns), behind the Deals door", () => {
    const tabs = jsxElements(CAMPAIGNS, "TabsTrigger").filter((t) => /value="buyer-blasts"/.test(t.attrs));
    expect(tabs.length).toBe(1);
  });
});
