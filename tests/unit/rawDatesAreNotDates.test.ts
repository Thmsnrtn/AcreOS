/**
 * `sql<Date>` is a label, not a conversion: a raw template's time arrives as
 * text like "2026-12-27 19:00:00.123", with no time zone. Code that trusted the
 * label dropped the value or compared it wrongly. Use drizzle's `max(column)`
 * or `min(column)`, or `.mapWith(column)`, which do convert.
 *
 * Read by parsing every server file, so a comment or a string never counts.
 * The sites below convert the text themselves, or are named as not doing so.
 * The list may only get shorter.
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** How many in each file, and what turns the text into a time. */
const HANDLED: Record<string, [count: number, how: string]> = {
  "server/jobs/dailyWindowJobs.ts": [1, "coerceDailyWindowSuccessAt("],
  "server/jobs/deadmanCheck.ts": [2, "new Date(d)"],
  "server/middleware/apiTelemetry.ts": [2, "new Date(r.firstSeenAt)"],
  "server/routes-founder-intelligence.ts": [1, "new Date(org.lastActiveAt)"],
  "server/routes-today.ts": [3, "latestIso("],
  "server/services/autopilot/loopHeartbeat.ts": [2, "new Date(d)"],
  "server/services/autopilot/opsWatch.ts": [1, "lastFail?.at"],
  "server/services/founderAway.ts": [3, "asDate("],
  // Not converted: a property with one snapshot is never due again. Fixing it
  // starts paid image reads on a schedule, so it waits for a founder decision.
  "server/services/propertyVisionReimaging.ts": [1, "r.lastSnapshotAt <= cutoff"],
  "server/services/solene/continuousLoop.ts": [1, "new Date(r.lastActivityAt"],
};

/** Raw `sql` templates labelled as a Date and left unconverted. */
function rawDates(fileName: string, text: string): number {
  if (!text.includes("sql<")) return 0;
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) && node.tag.text === "sql" && node.typeArguments?.some((t) => /\bDate\b/.test(t.getText()))) {
      const { parent } = node;
      if (!(ts.isPropertyAccessExpression(parent) && parent.name.text === "mapWith")) n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(fileName, text));
  return n;
}

describe("a raw database time is not treated as a Date", () => {
  it("sees the shapes it forbids, and not the ones that convert", () => {
    const count = (code: string) => rawDates("a.ts", code);
    expect(count("const q = { at: sql<Date | null>`max(${t.at})` };")).toBe(1);
    expect(count("const q = { at: sql<Date>`(SELECT MAX(at) FROM t)` };")).toBe(1);
    expect(count("const q = { at: sql<null | Date>`min(${t.at})`.as('x') };")).toBe(1);
    expect(count("const q = { at: sql<Date | null>`max(${t.at})`.mapWith(t.at), n: sql<number>`count(*)`, m: max(t.at) };")).toBe(0);
    expect(count("// sql<Date>`max(x)`\nconst s = 'sql<Date>`max(x)`';")).toBe(0);
  });

  it("every one in the server is known, and says how it is converted", () => {
    const files = listServerSources();
    expect(files.length).toBeGreaterThan(1000);
    const found: Record<string, number> = {};
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const n = rawDates(file, text);
      if (n === 0) continue;
      found[rel(file)] = n;
      const how = HANDLED[rel(file)]?.[1];
      if (how) expect(text, rel(file)).toContain(how);
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(HANDLED).map(([f, [n]]) => [f, n])));
  });
});
