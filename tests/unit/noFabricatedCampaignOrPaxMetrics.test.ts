/**
 * Two invented metrics with no production caller were deleted on 2026-12-21
 * (items 3 and 4 of docs/company/next-moves/2026-12-18-campaign-open-metrics-honest.md):
 *
 *   - `getCampaignBenchmarks()`: an uncited 31% open / 4.2% response / 1.8%
 *     conversion. Its reintroduction is caught by the campaign-engagement
 *     gate (campaignEngagementIsMeasuredOrAbsent.test.ts), whose register no
 *     longer carries it; this file pins only that the export stays gone.
 *   - `analyzePaxResponseQuality(orgId)` behind `GET /api/evolution/pax-quality`:
 *     it ignored the org and returned five hard-coded "patterns" rated
 *     4.5 … 3.2, served to any signed-in customer as if measured.
 *
 * The Pax half is the one with no other gate, so it is pinned by SHAPE, not by
 * name: no route anywhere under server/ may register that path, and no object
 * literal under server/ may pair a numeric-literal `rating` with a
 * numeric-literal `frequency` (the invented-distribution shape). Renaming the
 * function or moving the route to another file does not escape either check.
 * Parsed with the TypeScript compiler, so this file's own explanation (and the
 * tombstones) is never read as the defect.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import ts from "typescript";
import { listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import * as campaignEnhancements from "../../server/services/campaignEnhancements";
import * as contentEvolution from "../../server/services/contentEvolution";

// Reads every server source through a helper, so it declares the sweep budget.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const DELETED_PATH = "/api/evolution/pax-quality";
const ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "use"]);

type RouteHit = { file: string; path: string };
type ShapeHit = { file: string; line: number };

function isNumeric(e: ts.Expression | undefined): boolean {
  if (!e) return false;
  if (ts.isNumericLiteral(e)) return true;
  return ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand);
}

/** Route registrations (`x.get("/path", …)`) and invented rating distributions in one source. */
export function scan(file: string, text: string): { routes: RouteHit[]; shapes: ShapeHit[] } {
  const sf = parseSource(file, text);
  const routes: RouteHit[] = [];
  const shapes: ShapeHit[] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ROUTE_METHODS.has(n.expression.name.text) &&
      n.arguments.length > 0
    ) {
      const a0 = n.arguments[0];
      if (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0)) {
        routes.push({ file, path: a0.text });
      }
    }
    if (ts.isObjectLiteralExpression(n)) {
      const numericProps = new Set<string>();
      for (const p of n.properties) {
        if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && isNumeric(p.initializer)) {
          numericProps.add(p.name.text);
        }
      }
      if (numericProps.has("rating") && numericProps.has("frequency")) {
        shapes.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { routes, shapes };
}

const files = listServerSources();
const results = files.map((f) => scan(rel(f), fs.readFileSync(f, "utf8")));
const routes = results.flatMap((r) => r.routes);
const shapes = results.flatMap((r) => r.shapes);

describe("no invented campaign or Pax quality metrics", () => {
  it("reads the whole server population, and reads route registrations in it", () => {
    expect(files.length).toBeGreaterThan(1000);
    // The two sibling evolution routes prove the route walker reads the file
    // the deleted route lived in; a walker that stopped matching would read
    // exactly like a clean tree.
    const paths = new Set(routes.map((r) => r.path));
    expect(paths.has("/api/evolution/subject-lines/:campaignId")).toBe(true);
    expect(paths.has("/api/evolution/domain-whitelist")).toBe(true);
    expect(paths.has("/api/founder/pax-quality")).toBe(true);
  });

  it(`no server file registers ${DELETED_PATH}`, () => {
    expect(routes.filter((r) => r.path === DELETED_PATH)).toEqual([]);
  });

  it("no server object literal invents a rating distribution", () => {
    expect(shapes).toEqual([]);
  });

  it("the deleted exports stay deleted", () => {
    expect("getCampaignBenchmarks" in campaignEnhancements).toBe(false);
    expect("analyzePaxResponseQuality" in contentEvolution).toBe(false);
  });
});

describe("canaries — each shape the gate relies on goes red", () => {
  it("a route registration of the deleted path, in any file, on any router name", () => {
    const src = `export function r(router: any) { router.get("${DELETED_PATH}", (_q: any, s: any) => s.json({})); }`;
    expect(scan("server/elsewhere.ts", src).routes).toEqual([{ file: "server/elsewhere.ts", path: DELETED_PATH }]);
  });

  it("an invented rating distribution, under any function name, including negative literals", () => {
    const src = `export function anything() { return [{ pattern: "x", rating: 4.5, frequency: 35 }, { rating: -1, "frequency": 2 }]; }`;
    expect(scan("server/x.ts", src).shapes.length).toBe(2);
  });

  it("a MEASURED rating (computed, not a literal) is not the defect", () => {
    const src = `export function m(rows: any[]) { return rows.map((r) => ({ rating: r.avg, frequency: r.n })); }`;
    expect(scan("server/x.ts", src).shapes).toEqual([]);
  });

  it("the defect inside a comment is not read as code", () => {
    const src = `// app.get("${DELETED_PATH}") returned { rating: 4.5, frequency: 35 }\nexport const x = 1;`;
    expect(scan("server/x.ts", src)).toEqual({ routes: [], shapes: [] });
  });
});
