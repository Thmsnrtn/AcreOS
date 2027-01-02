/**
 * A customer's day is their own organization's day, never UTC's.
 *
 * `clock.now().toISOString().slice(0, 10)` is the UTC day, and in the US
 * evening that is already tomorrow. Until 2026-12-28 it decided what day a
 * payoff was quoted to, the date on a letter, and when rent, a deadline or a
 * deposit turned late. The right rule is `server/utils/orgToday.ts`.
 *
 * This reads every server source as a syntax tree and lists each place that
 * takes the UTC day (or month) of now, or asks the database for CURRENT_DATE.
 * The register below holds the ones where UTC is right, by count, so a new one
 * fails here until somebody says why a customer's day is not what it needs.
 *
 * What it does not read: a day passed in by a caller, and lateness counted from
 * an instant without ever writing the day out.
 */
import fs from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** The lines of `sf` that read the UTC day or month of now. */
function utcDaysOfNow(sf: ts.SourceFile): number[] {
  const nowNames = new Set<string>();

  const isNow = (e: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return isNow(e.expression);
    if (ts.isIdentifier(e)) return nowNames.has(e.text);
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return isNow(e.right);
    if (ts.isCallExpression(e)) return e.expression.getText(sf).replace(/\s/g, "") === "clock.now";
    if (ts.isNewExpression(e) && e.expression.getText(sf) === "Date") {
      const args = e.arguments ?? [];
      return args.length === 0 || (args.length === 1 && isNowMs(args[0]));
    }
    return false;
  };
  // Now in milliseconds, plus or minus anything.
  const isNowMs = (e: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(e)) return isNowMs(e.expression);
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.PlusToken || e.operatorToken.kind === ts.SyntaxKind.MinusToken)) return isNowMs(e.left) || isNowMs(e.right);
    if (ts.isCallExpression(e)) {
      const callee = e.expression.getText(sf).replace(/\s/g, "");
      if (callee === "clock.nowMs" || callee === "Date.now") return true;
      return ts.isPropertyAccessExpression(e.expression) && /^(getTime|valueOf)$/.test(e.expression.name.text) && isNow(e.expression.expression);
    }
    return isNow(e);
  };

  // A name given now is now; a name built from that one is too, so repeat.
  for (let size = -1; size !== nowNames.size; ) {
    size = nowNames.size;
    const name = (n: ts.Node): void => {
      if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && n.initializer && ts.isIdentifier(n.name) && isNow(n.initializer)) nowNames.add(n.name.text);
      ts.forEachChild(n, name);
    };
    name(sf);
  }

  const lines: number[] = [];
  const hit = (n: ts.Node) => lines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
  const read = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(slice|substring|substr|split)$/.test(n.expression.name.text)) {
      const iso = n.expression.expression;
      const args = n.arguments.map((a) => a.getText(sf)).join(",").replace(/\s/g, "");
      if (
        (/^0,(10|7)$/.test(args) || /^["'`]T["'`]$/.test(args)) &&
        ts.isCallExpression(iso) && ts.isPropertyAccessExpression(iso.expression) &&
        iso.expression.name.text === "toISOString" && isNow(iso.expression.expression)
      ) hit(n);
    }
    // The database's own day is UTC's as well. SQL is only ever a string here.
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      for (const _ of n.text.replace(/--.*$/gm, "").matchAll(/\bCURRENT_DATE\b|\bnow\(\)::date\b/gi)) hit(n);
    }
    ts.forEachChild(n, read);
  };
  read(sf);
  return lines;
}

const PLATFORM = "a platform or founder figure: RangeMeridian's own day, no customer's";
const BUCKET = "a key or window that only has to be the same for everybody; no customer reads the day";
const FILE_NAME = "the name of a downloaded file, not a date in it";
const NIGHTLY = "a nightly job over every organization";

const UTC_DAY_IS_RIGHT: Record<string, { count: number; why: string }> = {
  "server/agents/founder-digest.ts": { count: 1, why: PLATFORM },
  "server/agents/growth.ts": { count: 3, why: PLATFORM },
  "server/agents/operations.ts": { count: 1, why: PLATFORM },
  "server/agents/revenue.ts": { count: 1, why: PLATFORM },
  "server/jobs/autonomousDealMachine.ts": { count: 1, why: `${NIGHTLY}: the day is only the once-a-day key of the morning email; the date printed in it is the organization's own` },
  "server/jobs/costOptimizer.ts": { count: 1, why: PLATFORM },
  "server/jobs/founderChatBackgroundTaskRunner.ts": { count: 2, why: PLATFORM },
  "server/jobs/morningBrief.ts": { count: 1, why: PLATFORM },
  "server/jobs/redemptionClockRefresh.ts": { count: 1, why: `${NIGHTLY}: alerts are read the next morning; a deadline counts as passed only by the organization's day` },
  "server/jobs/redemptionPush.ts": { count: 1, why: `${NIGHTLY}: it queues deadline alerts in the morning, when every US zone is on UTC's date` },
  "server/jobs/soleneJobs.ts": { count: 1, why: PLATFORM },
  "server/jobs/transparencyReportAggregator.ts": { count: 2, why: PLATFORM },
  "server/routes-ai-cost.ts": { count: 1, why: PLATFORM },
  "server/routes-billing.ts": { count: 1, why: `${BUCKET}: the month usage was metered under, which credits.ts writes` },
  "server/routes-campaigns.ts": { count: 1, why: "chart buckets: replies are grouped by the UTC day they were logged, so the axis must be too" },
  "server/routes-due-diligence.ts": { count: 1, why: `${BUCKET}: the public preview's daily rate limit` },
  "server/routes-finance.ts": { count: 1, why: FILE_NAME },
  "server/routes-founder-cockpit.ts": { count: 2, why: PLATFORM },
  "server/routes-founder-cost.ts": { count: 1, why: PLATFORM },
  "server/routes-import-export.ts": { count: 4, why: FILE_NAME },
  "server/routes-leads.ts": { count: 1, why: FILE_NAME },
  "server/routes-market-intelligence.ts": { count: 1, why: FILE_NAME },
  "server/routes-pax-controls.ts": { count: 1, why: `${BUCKET}: the send limiter's daily key, which autonomyGuardrails.ts writes` },
  "server/routes-properties.ts": { count: 1, why: FILE_NAME },
  "server/services/aiCostAlert.ts": { count: 1, why: PLATFORM },
  "server/services/aiQuotaService.ts": { count: 1, why: `${BUCKET}: the partition key of ai_usage_daily` },
  "server/services/autonomyGuardrails.ts": { count: 3, why: `${BUCKET}: the send limiter's daily key` },
  "server/services/autonomyScoreV14.ts": { count: 6, why: PLATFORM },
  "server/services/autopilot/funnelHealth.ts": { count: 1, why: PLATFORM },
  "server/services/countyEndpointDiscovery.ts": { count: 1, why: "a note on RangeMeridian's own county endpoint register, about when it was found" },
  "server/services/countyOpportunityScore.ts": { count: 1, why: "how far back a news search looks: ninety days, give or take one" },
  "server/services/coverageLedger.ts": { count: 2, why: "a note on RangeMeridian's own county endpoint register, about when it was probed" },
  "server/services/creatorProgram.ts": { count: 1, why: `${BUCKET}: a batch reference` },
  "server/services/credits.ts": { count: 3, why: `${BUCKET}: the month usage is metered and billed under` },
  "server/services/directMail.ts": { count: 2, why: "the estimated arrival of a simulated test piece: nothing is mailed" },
  "server/services/etlHandlers.ts": { count: 1, why: `${NIGHTLY}: the build date of a statewide parcel file` },
  "server/services/finance/costWarning.ts": { count: 1, why: PLATFORM },
  "server/services/forecasting/forecastLedger.ts": { count: 2, why: PLATFORM },
  "server/services/forecasting/vintageRecorder.ts": { count: 1, why: PLATFORM },
  "server/services/founder-chat/tools/synthesis.ts": { count: 1, why: PLATFORM },
  "server/services/intelligence/budget.ts": { count: 1, why: PLATFORM },
  "server/services/landData/countyPipeline.ts": { count: 1, why: "the retrieval date of a public county file RangeMeridian downloads" },
  "server/services/leaseExpiryDetector.ts": { count: 3, why: `${NIGHTLY}: it reads a day wide of UTC, then holds each ended lease to its own organization's date` },
  "server/services/onboarding/sampleSeeder.ts": { count: 1, why: "sample records, dated around whenever they are made" },
  "server/services/onboarding/sampleTaxFixtures.ts": { count: 1, why: "sample records, dated around whenever they are made" },
  "server/services/pillarReviewer.ts": { count: 1, why: PLATFORM },
  "server/services/propertyVisionReimaging.ts": { count: 1, why: `${BUCKET}: how often a property's picture is taken again` },
  "server/services/publicParcelReport.ts": { count: 1, why: `${BUCKET}: one capacity alert a day for a page with no customer behind it` },
  "server/services/recognitionWorker.ts": { count: 1, why: PLATFORM },
  "server/services/rentCycle.ts": { count: 2, why: `${NIGHTLY}: it posts scheduled rent and finds late rent in the morning, when every US zone is on UTC's date` },
  "server/services/selfAssessmentAgent.ts": { count: 1, why: PLATFORM },
  "server/services/solene/capitalTracker.ts": { count: 1, why: PLATFORM },
  "server/services/tax/correctCertificate.ts": { count: 1, why: "the nightly job's key for its last-week alert, which is named by the UTC day it ran; the deadline itself is judged by the organization's day" },
  "server/services/trust/givingService.ts": { count: 1, why: PLATFORM },
  "server/services/unitEconomics.ts": { count: 3, why: PLATFORM },
  "server/storage/platformOpsRepo.ts": { count: 1, why: PLATFORM },
};

describe("a customer's day is their own organization's day", () => {
  const files = listServerSources();
  const found = new Map<string, number[]>();
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    if (!/toISOString|CURRENT_DATE|::date/i.test(text)) continue;
    const lines = utcDaysOfNow(parseSource(f, text));
    if (lines.length) found.set(rel(f), lines);
  }

  it("reads the server's whole source", () => {
    expect(files.length).toBeGreaterThan(1200);
    expect(files.map(rel)).toEqual(expect.arrayContaining([
      "server/routes-notes.ts", "server/routes-rent-ledger.ts", "server/ai/taxCertificateTools.ts",
      "server/services/settlementRail/payoffLetter.ts", "server/services/tax/certificateClock.ts",
    ]));
  });

  it("takes UTC's day only where the register says why", () => {
    const wrong = [...new Set([...found.keys(), ...Object.keys(UTC_DAY_IS_RIGHT)])].flatMap((file) => {
      const lines = found.get(file) ?? [];
      const allowed = UTC_DAY_IS_RIGHT[file]?.count ?? 0;
      return lines.length === allowed ? [] : [`${file}: ${lines.length} (lines ${lines.join(", ")}), register says ${allowed}`];
    });
    expect(wrong, "Use orgTodayIso(orgId) or zoneTodayIso(req.organization?.timezone) from server/utils/orgToday.ts for anything a customer reads. Register a site only when UTC's day is the right one.").toEqual([]);
  });

  it("gives a reason for every one", () => {
    for (const [file, { why }] of Object.entries(UTC_DAY_IS_RIGHT)) expect(why.length, file).toBeGreaterThan(20);
  });

  it.each([
    ["the plain read", `const d = clock.now().toISOString().slice(0, 10);`],
    ["split on T", `const d = new Date().toISOString().split("T")[0];`],
    ["substring", `const d = clock.now().toISOString().substring(0, 10);`],
    ["the month", `const m = clock.now().toISOString().slice(0, 7);`],
    ["a name given now", `const today = clock.now(); f(today.toISOString().slice(0, 10));`],
    ["a parameter that defaults to now", `function f(now: Date = clock.now()) { return now.toISOString().slice(0, 10); }`],
    ["a caller's time or now", `const at = given ?? clock.now(); f(at.toISOString().slice(0, 10));`],
    ["a horizon from the clock", `const d = new Date(clock.nowMs() + 30 * 86_400_000).toISOString().slice(0, 10);`],
    ["a horizon from a name given now", `const n = clock.now(); const h = new Date(n.getTime() + 5 * DAY); f(h.toISOString().slice(0, 10));`],
    ["a name declared below its use", `const f = () => later.toISOString().slice(0, 10); const later = new Date(base.getTime()); const base = clock.now();`],
    ["CURRENT_DATE in a query", "db.execute(sql`SELECT ${x}, (due - CURRENT_DATE) FROM t`);"],
    ["now()::date in a query", "db.execute(sql`SELECT now()::date`);"],
  ])("sees %s", (_shape, code) => {
    expect(utcDaysOfNow(parseSource("fixture.ts", code))).toHaveLength(1);
  });

  it.each([
    ["the organization's day", `const d = await orgTodayIso(orgId); const e = zoneTodayIso(org.timezone);`],
    ["a stored day", `const d = row.dueDate.toISOString().slice(0, 10);`],
    ["the whole instant", `const at = clock.now().toISOString();`],
    ["a comment", "// clock.now().toISOString().slice(0, 10)\n/* CURRENT_DATE */ const a = 1;"],
    ["a comment inside a query", "sql`SELECT 1 -- CURRENT_DATE\n`;"],
  ])("leaves %s alone", (_shape, code) => {
    expect(utcDaysOfNow(parseSource("fixture.ts", code))).toEqual([]);
  });
});
