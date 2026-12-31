/**
 * Every unit an engine puts on an assumption is one the shared formatter knows,
 * and no engine writes raw cents into a sentence.
 *
 * The desks printed an assumption's bare number, so a $142,339.12 payoff read
 * "14233912" and a rent step read "150000 -> 157500 cents/month". The engine
 * files are parsed, not searched, so a comment is never mistaken for a unit.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { commercialUnderwriteEngine } from "../../server/services/economics/engines/commercialUnderwrite";
import { ALL_ENGINES } from "../../server/services/economics/engines";
import { computeScenario } from "../../shared/economics/scenario";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "../..");
const DIR = "server/services/economics/engines";
const KNOWN = new Set(["cents", "ratio", "percent", "multiple", "months", "days"]);

/** The engines a file declares, and every assumption literal: an object with `key`, `value` and `origin`. */
function readEngines(file: string) {
  const source = ts.createSourceFile(file, readFileSync(join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true);
  let engines = 0;
  const found: Array<{ key: string; unit: string | null; value: string }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) {
      const type = node.type?.getText(source);
      if (type === "EngineSpec") engines++;
      if (type === "readonly EngineSpec[]" && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
        engines += node.initializer.elements.length;
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      const props = new Map<string, ts.Expression | null>();
      for (const p of node.properties) {
        if (ts.isPropertyAssignment(p)) props.set(p.name.getText(source), p.initializer);
        else if (ts.isShorthandPropertyAssignment(p)) props.set(p.name.text, null);
      }
      if (props.has("key") && props.has("value") && props.has("origin")) {
        const unit = props.get("unit");
        found.push({
          key: props.get("key")?.getText(source) ?? "key",
          value: props.get("value")?.getText(source) ?? "value",
          unit: unit ? (ts.isStringLiteral(unit) ? unit.text : `not a literal: ${unit.getText(source)}`) : null,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { engines, found };
}

/** The core engines live beside the scenario contract; the rest have a file each. */
const files = [
  "shared/economics/scenario.ts",
  ...readdirSync(join(ROOT, DIR)).filter((f) => f.endsWith(".ts") && f !== "index.ts").map((f) => `${DIR}/${f}`),
];
const read = files.map((file) => ({ file, ...readEngines(file) }));
const all = read.flatMap(({ file, found }) => found.map((a) => ({ file, ...a })));

describe("engine assumptions are printed in their unit", () => {
  it("reads every registered engine", () => {
    expect(read.reduce((n, f) => n + f.engines, 0)).toBe(ALL_ENGINES.length);
    // A parse that quietly stops matching would read as a clean result.
    expect(all.filter((a) => a.unit !== null).length).toBeGreaterThanOrEqual(17);
  });

  it("uses only units the formatter prints", () => {
    expect(all.filter((a) => a.unit !== null && !KNOWN.has(a.unit.split(" ")[0]))).toEqual([]);
  });

  it("never carries cents without saying so", () => {
    const bare = /\w*Cents\b/;
    expect(
      all.filter((a) => bare.test(a.value) && a.unit?.split(" ")[0] !== "cents" && !/(exactDollars|usd)\(/.test(a.value)),
    ).toEqual([]);
  });

  it("the commercial desk's rent lines are in dollars", () => {
    const body = computeScenario(
      {
        subjectType: "property",
        subjectId: 1,
        label: "t",
        engineId: commercialUnderwriteEngine.id,
        inputs: {
          purchasePriceCents: 200_000_000,
          leaseCount: 3,
          asOfMonth: "2026-11",
          baseMonthlyRentCents: 1_500_000,
          escalatedMonthlyRentCents: 1_575_050,
          expiringWithin12MonthsMonthlyRentCents: 525_000,
          rentableSqft: 10_000,
          measuredOpExRowCount: 24,
          measuredOpExMonthsCovered: 12,
          measuredOpExMonthlyCents: 600_000,
        },
      },
      ALL_ENGINES,
    );
    const value = (key: string) => body.assumptions.find((a) => a.key === key)?.value;
    expect(value("rent_escalation")).toBe("$15,000 → $15,750.50 per month");
    expect(value("rollover_exposure")).toBe("$5,250 per month expiring within 12 months");
  });
});
