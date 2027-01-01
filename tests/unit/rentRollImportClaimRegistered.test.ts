/**
 * Bar (g), buy_and_hold, claims pass B-1: "…then bring in your rent roll —
 * tenants, leases, and charges import together." (onboarding data step).
 *
 * The 2026-12-08 claims pass found two defects on this path: an impossible
 * lease date reached the `date` column insert and came back as a 500, and a
 * lease that ended before it started was stored ACTIVE with a rent charge.
 * Both were cured, and walk B-1 (2026-12-17, 74/74 PASS, in the repo) proved
 * the import end to end on staging. Nothing registered the sentence.
 *
 * As with T-2 and W-2, the claim is verified against the B-1 source ALONE
 * (the truth engine otherwise credits tokens to the first source holding
 * them), and each behaviour the source names is checked against the code.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { verifyClaim } from "../../server/services/truth-engine";
import { isCalendarDate } from "../../shared/dates/calendar";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const AUDIT = "scripts/audit-public-claims.ts";
const SURFACE = "client/src/data/onboarding-verticals-data.ts";
const ANCHOR = "bring in your rent roll — tenants, leases, and charges import together";
const ROUTE = "server/routes-rent-roll-import.ts";
const PANEL = "client/src/components/rentals/units-panel.tsx";
const WALK = "docs/evidence/2026-12-17/walk-b1-rent-roll-import.md";
const DATES_TEST = "tests/unit/rentRollImportDates.realdb.test.ts";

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

/** The route file as a parsed tree, comments never visited. */
const routeSf = () => ts.createSourceFile(ROUTE, read(ROUTE), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** The initializer text of a top-level `const name = …` in the route file. */
function constInit(name: string): string {
  let out = "";
  routeSf().forEachChild(function walk(n): void {
    if (ts.isVariableDeclaration(n) && n.name.getText() === name && n.initializer) out = stripComments(n.initializer.getText());
    ts.forEachChild(n, walk);
  });
  return out;
}

/** The body text of each `app.post(path, …)` registration whose path ends with `suffix`. */
function postHandlers(suffix: string): string[] {
  const out: string[] = [];
  routeSf().forEachChild(function walk(n): void {
    if (
      ts.isCallExpression(n) &&
      n.expression.getText() === "app.post" &&
      n.arguments.length > 0 &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      n.arguments[0].text.endsWith(suffix)
    ) {
      out.push(stripComments(n.getText()));
    }
    ts.forEachChild(n, walk);
  });
  return out;
}

describe("buy_and_hold (g) B-1 is a register line", () => {
  const { claims, sources } = register();
  const entry = claims.find((c) => c.anchor === ANCHOR);
  const b1 = sources.filter((s) => /\bB-1\b/.test(s.name ?? ""));

  it("the register parses (vacuity)", () => {
    expect(claims.length).toBeGreaterThan(25);
    expect(sources.length).toBeGreaterThan(25);
  });

  it("the line is registered as in-app copy, and the onboarding data step renders its anchor", () => {
    expect(entry, "no register line carries this anchor").toBeDefined();
    expect(entry!.surface).toBe("inapp");
    expect(literals(SURFACE).some((l) => l.includes(ANCHOR)), `anchor not rendered by ${SURFACE}`).toBe(true);
  });

  it("exactly one B-1 source backs it, it cites the walk record, and every file it cites exists", () => {
    expect(b1.length).toBe(1);
    const files = b1[0].ref.match(/[\w./-]+\.(?:ts|tsx|md)\b/g) ?? [];
    expect(files.length, "the B-1 source cites too few files").toBeGreaterThanOrEqual(5);
    for (const f of [WALK, ROUTE, PANEL, DATES_TEST]) expect(files, `the B-1 source does not cite ${f}`).toContain(f);
    for (const f of files) expect(existsSync(path.join(ROOT, f)), `cites missing ${f}`).toBe(true);
  });

  it("the walk record it cites is the 74/74 PASS walk of this path", () => {
    const walk = read(WALK);
    expect(walk).toMatch(/Verdict: PASS — 74\/74 checks/);
    expect(walk).toMatch(/rent-roll\/import/);
  });

  it("the claim verifies against the B-1 source ALONE, not on borrowed tokens", async () => {
    const r = await verifyClaim(entry!.claim, [{ name: b1[0].name, ref: b1[0].ref, content: b1[0].content }]);
    expect(r.unmatchedTokens).toEqual([]);
    expect(r.verified).toBe(true);
  });

  it("the source states the scope: no charge history is imported", () => {
    expect(b1[0].content).toMatch(/does not bring in charge history/);
  });
});

describe("buy_and_hold (g) B-1: each behaviour the source names is where the code puts it", () => {
  it("a lease date is a real calendar day: the refine is on the shared calendar check, and that check refuses impossible days", () => {
    expect(constInit("leaseDate")).toMatch(/\.refine\(isCalendarDate, "is not a real calendar date"\)/);
    expect(isCalendarDate("2027-02-30")).toBe(false);
    expect(isCalendarDate("2026-12-01")).toBe(true);
  });

  it("both lease dates go through leaseDate, and a lease that ends before it starts is refused on leaseEnd", () => {
    const schema = constInit("unitSchema");
    expect(schema).toMatch(/leaseStart: leaseDate,/);
    expect(schema).toMatch(/leaseEnd: leaseDate,/);
    expect(schema).toMatch(/\.superRefine\(\(u, ctx\) => \{[\s\S]*u\.leaseEnd < u\.leaseStart[\s\S]*ctx\.addIssue\(\{[\s\S]*path: \["leaseEnd"\]/);
  });

  it("preview and import both refuse a bad roll with a 422 before anything is read or written", () => {
    for (const suffix of ["/rent-roll/preview", "/rent-roll/import"]) {
      const handlers = postHandlers(suffix);
      expect(handlers.length, suffix).toBe(1);
      const h = handlers[0];
      const guard = h.indexOf("if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);");
      expect(guard, `${suffix} has no 422 guard on the parsed roll`).toBeGreaterThan(h.indexOf("rentRollSchema.safeParse(req.body)"));
      expect(h.indexOf("rentRollSchema.safeParse(req.body)"), suffix).toBeGreaterThan(-1);
      const firstDb = h.search(/\b(?:db|tx)\.(?:select|insert|update|delete|transaction)\b/);
      expect(firstDb, `${suffix} reads no database at all`).toBeGreaterThan(-1);
      expect(guard, `${suffix} touches the database before refusing a bad roll`).toBeLessThan(firstDb);
    }
  });

  it("the preview writes nothing", () => {
    const [preview] = postHandlers("/rent-roll/preview");
    expect(preview).not.toMatch(/\.(?:insert|update|delete)\(|\.transaction\(/);
  });

  it("the import writes in one transaction, and a stated lease's charge is the platform planner's verdict", () => {
    const [imp] = postHandlers("/rent-roll/import");
    expect(imp.match(/db\.transaction\(/g)?.length).toBe(1);
    // 2027-01-01: the preview asks the same question, so the verdict is in one function both call.
    expect(imp).toMatch(/const planned = importedMonthCharge\(u, today\);/);
    expect(imp).toMatch(/seed = planned\.charge;/);
    const body = (name: string) => {
      let found = "";
      routeSf().forEachChild(function walk(n): void {
        if (ts.isFunctionDeclaration(n) && n.name?.text === name && n.body) found = stripComments(n.body.getText());
        ts.forEachChild(n, walk);
      });
      return found;
    };
    expect(body("rowsToBeLeftOut")).toMatch(/importedMonthCharge\(u, args\.today\)/);
    expect(body("importedMonthCharge")).toMatch(/return planCurrentMonthCharge\(\{/);
    expect(body("planCurrentMonthCharge")).toMatch(/planRentCharges\(\{/);
  });

  it("the units panel is the client caller: it posts the pasted roll to the import", () => {
    expect(literals(PANEL).some((l) => l === "/rent-roll/import"), `${PANEL} does not post to the import`).toBe(true);
  });

  it("the real-database proof the source cites exercises the refusals and the charge rule", () => {
    const t = read(DATES_TEST);
    expect(t).toMatch(/refuses %s with a 422 naming the field, and writes nothing/);
    expect(t).toMatch(/seeds no charge for a lease that starts mid-month this month/);
  });
});
