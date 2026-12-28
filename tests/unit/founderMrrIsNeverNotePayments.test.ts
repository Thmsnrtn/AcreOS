/**
 * RangeMeridian MRR on a founder surface is never borrower note payments.
 *
 * The `payments` table holds BORROWER NOTE PAYMENTS: money a customer's
 * borrowers paid the customer, in numeric DOLLARS. It is not RangeMeridian revenue.
 * Founder surfaces summed it and showed the result as RangeMeridian "MRR", "ARR" and
 * "Revenue" — and read its dollars as cents:
 *
 *   - the weekly founder digest's "Est. MRR" / "Est. ARR" / "Rev WoW" tiles;
 *   - GET /api/founder/intelligence/pulse `revenue.estimatedMrrCents` (=
 *     last-30-day note payments) and `arrCents`;
 *   - GET /api/founder/intelligence/mrr, which plotted monthly note payments
 *     as MRR, ran a linear-regression "forecast" on them and attached an
 *     invented confidence (`0.9 - i * 0.15`), on the mounted
 *     /founder/customers/health page;
 *   - the Ledger agent's `revenue30dCents` and the strategic-proposal prompt's
 *     "Payments (7d): N charges", both read by a model as RangeMeridian revenue.
 *
 * The one RangeMeridian MRR is `liveMrrDetail()` (list price, billed not collected,
 * always labelled), with history in `mrr_snapshots`.
 *
 * The gate reads a DERIVED population (every founder-facing server file, by
 * glob, plus the founder-feeding modules named below) and holds:
 *   1. a file that reads the `payments` table is on an explicit allowlist that
 *      says what the figure is called on its surface, and that name is in the
 *      file;
 *   2. no function that reads `payments` in an allowlisted file names anything
 *      MRR or ARR;
 *   3. each MRR surface (digest, /pulse, /mrr, the revenue agent) calls the
 *      imported `liveMrrDetail()`;
 *   4. /mrr and its chart carry no forecast, confidence or invented fraction,
 *      and nothing on the MRR history path turns "not measured" into 0.
 * Rules are read from a TypeScript parse of the comment-stripped source, so a
 * comment that names a forbidden shape cannot be mistaken for it.
 * Then the behaviour: the pure helpers, and the two routes over a fake reader.
 *
 * READERS (2026-12-18, second pass). Every other founder reader of RangeMeridian MRR
 * goes through liveMrrDetail() too. Before it:
 *   - the `forge_revenue` resolver and GET /business-intelligence SUMmed
 *     `organizations.monthly_price_cents`, a column that does not exist — the
 *     resolver's Promise.allSettled turned the throw into "MRR $0" for every
 *     agent prompt, the morning briefing ("Revenue data loading") and the CEO
 *     command bridge ("MRR: $0"); the BI route 500'd on every call;
 *   - GET /revenue-protection served `mrrAtRiskCents` as a hard-coded 0;
 *   - GET /api/founder/pulse served a hard-coded `MRR_CENTS = 0`;
 *   - the Bridge re-derived MRR inline and drew a history reconstructed
 *     backwards from today's orgs;
 *   - the CEO bridge and the morning briefing read forge keys
 *     (`mrrGrowthPct`, `criticalChurnOrgs`) that no resolver produces, so
 *     "At-risk accounts: 0" / "No accounts at risk" was printed regardless.
 * The gates below: (a) no server source names `monthly_price_cents` while the
 * schema does not define it; (b) each of those readers calls the imported
 * liveMrrDetail(); (c) MRR at risk is never a literal 0; (d) a consumer of the
 * forge resolver reads only keys the resolver actually returns; (e) prose and
 * prompts render the figure through describeListPriceMrr(). Behaviour lives
 * in founderMrrReadersAreCanonical.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import ts from "typescript";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// This gate walks server/ (the founder population and the
// monthly_price_cents sweep); under the coverage run that does not fit the
// suite's 30s default, and a killed gate reports nothing. Declared, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");

// ── Fakes for the behavioural half (hoisted above every import) ─────────────
const h = vi.hoisted(() => ({
  tables: [] as unknown[],
  rowsFor: (_t: unknown): unknown[] => [],
  live: async (): Promise<{ cents: number; payingOrgs: number; basis: "list_price" }> => ({
    cents: 0,
    payingOrgs: 0,
    basis: "list_price",
  }),
}));

function fakeReader() {
  const chain = () => {
    let table: unknown;
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "limit", "groupBy", "leftJoin", "innerJoin", "offset"]) q[m] = () => q;
    q.from = (t: unknown) => {
      table = t;
      h.tables.push(t);
      return q;
    };
    q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
      Promise.resolve()
        .then(() => h.rowsFor(table))
        .then(ok, bad);
    return q;
  };
  return { select: () => chain() };
}

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: () => {
        throw new Error("primary db is not used by these tests");
      },
    }),
  },
}));
vi.mock("../../server/db-replica", () => ({
  dbForReads: async () => fakeReader(),
  dbForReadsSync: () => fakeReader(),
}));
vi.mock("../../server/services/finance/runwayModel", async (orig) => ({
  ...(await orig<object>()),
  liveMrrDetail: () => h.live(),
}));
vi.mock("../../server/services/founder", async (orig) => ({
  ...(await orig<object>()),
  isFounderIdentity: () => true,
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import router from "../../server/routes-founder-intelligence";
import {
  LIST_PRICE_MRR_LABEL,
  monthlyMrrFromSnapshots,
  mrrChangePct,
  trailingMonthKeys,
} from "../../server/services/finance/mrrTrajectory";
import { mrrSnapshots, organizations, payments } from "@shared/schema";
import { getTableColumns } from "drizzle-orm";

// ── Population ──────────────────────────────────────────────────────────────

function walk(dir: string): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs, { recursive: true, encoding: "utf8" }).map((f) => join(dir, f));
}

const isSource = (f: string) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !/__tests__/.test(f);

/** Founder-facing server files, derived from the tree — not a hand list. */
function founderPopulation(): string[] {
  const set = new Set<string>();
  for (const f of readdirSync(join(ROOT, "server"))) {
    if (/^routes-founder.*\.ts$/.test(f)) set.add(`server/${f}`);
  }
  for (const f of readdirSync(join(ROOT, "server/jobs"))) {
    if (/^founder.*\.ts$/.test(f)) set.add(`server/jobs/${f}`);
  }
  for (const f of readdirSync(join(ROOT, "server/services"), { withFileTypes: true })) {
    if (f.isFile() && /^founder.*\.ts$/.test(f.name)) set.add(`server/services/${f.name}`);
    if (f.isDirectory() && /^founder/.test(f.name)) for (const g of walk(`server/services/${f.name}`)) set.add(g);
  }
  // Founder-feeding modules outside those names: the revenue agent, the
  // agent-data resolvers every founder briefing/agent context reads, and the
  // strategic-proposal prompt about RangeMeridian's own business.
  for (const f of [
    "server/routes-founder-intelligence.ts",
    "server/agents/revenue.ts",
    "server/services/agentDataResolvers.ts",
    "server/services/strategicProposals.ts",
  ]) set.add(f);
  return [...set].map((f) => relative(ROOT, join(ROOT, f))).filter(isSource).sort();
}

/** Measured 2026-12-18: 92. It may grow; it falling means a glob stopped matching. */
const POPULATION_FLOOR = 92;

/**
 * Files allowed to read `payments`, and what the figure is called on their
 * surface. The name must appear in the file, and must not be MRR/ARR.
 */
const NOTE_PAYMENT_READERS: Record<string, { surfaceName: string }> = {
  "server/services/strategicProposals.ts": {
    surfaceName: "Customer note payments received from their borrowers (7d, all orgs; NOT RangeMeridian revenue)",
  },
  "server/services/agentDataResolvers.ts": {
    surfaceName: "customerNotePaymentsReceived30dUsd",
  },
  // The Letter's customer-outcomes block (#1473): a COUNT of completed note
  // payments customers received this week vs last, rendered by
  // shared/outcomes/founderWeek.ts as "Note payments customers received: …".
  // No amount is read; RangeMeridian MRR in the same report is mrrNow.
  "server/services/founder/founderWeek.ts": {
    surfaceName: "notePayments",
  },
};

// ── Parsing ─────────────────────────────────────────────────────────────────

function parse(rel: string): ts.SourceFile {
  const text = stripComments(readFileSync(join(ROOT, rel), "utf8"));
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function visit(node: ts.Node, fn: (n: ts.Node) => void) {
  fn(node);
  node.forEachChild((c) => visit(c, fn));
}

const SQL_PAYMENTS = /\b(from|join|into|update)\s+"?payments"?\b/i;

/** Every node in `sf` that reads the `payments` table, by any spelling. */
function paymentReads(sf: ts.SourceFile): ts.Node[] {
  const tableNames = new Set<string>();
  const namespaces = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!/shared\/schema/.test(st.moduleSpecifier.text)) continue;
    const b = st.importClause?.namedBindings;
    if (b && ts.isNamedImports(b)) {
      for (const el of b.elements) if ((el.propertyName ?? el.name).text === "payments") tableNames.add(el.name.text);
    }
    if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
  }
  const reads: ts.Node[] = [];
  visit(sf, (n) => {
    if (ts.isIdentifier(n) && tableNames.has(n.text)) {
      const p = n.parent;
      const isImport = ts.isImportSpecifier(p);
      const isMemberName = ts.isPropertyAccessExpression(p) && p.name === n;
      const isKey = (ts.isPropertyAssignment(p) || ts.isPropertySignature(p)) && p.name === n;
      if (!isImport && !isMemberName && !isKey) reads.push(n);
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === "payments") {
      const obj = n.expression.getText(sf);
      if (namespaces.has(obj) || /(^|\.)query$/.test(obj)) reads.push(n);
    }
    if (
      (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) &&
      SQL_PAYMENTS.test(n.text)
    ) {
      reads.push(n);
    }
  });
  return reads;
}

function enclosingFunction(n: ts.Node): ts.Node {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) return p;
  }
  return n.getSourceFile();
}

function words(text: string): string[] {
  return text
    .split(/[^A-Za-z0-9]+/)
    .flatMap((t) => t.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" "))
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** Every identifier and string-literal word in a unit. */
function unitWords(unit: ts.Node): string[] {
  const out: string[] = [];
  visit(unit, (n) => {
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) out.push(...words(n.text));
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)) {
      out.push(...words(n.text));
    }
  });
  return out;
}

/** The handler of `router.get("<path>", …)`. */
function routeHandler(sf: ts.SourceFile, path: string): ts.Node | null {
  let found: ts.Node | null = null;
  visit(sf, (n) => {
    if (found || !ts.isCallExpression(n)) return;
    const callee = n.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "get") return;
    const first = n.arguments[0];
    if (!first || !ts.isStringLiteral(first) || first.text !== path) return;
    const last = n.arguments[n.arguments.length - 1];
    if (last && ts.isFunctionLike(last)) found = last;
  });
  return found;
}

function functionNamed(sf: ts.SourceFile, name: string): ts.Node | null {
  let found: ts.Node | null = null;
  visit(sf, (n) => {
    if (!found && ts.isFunctionDeclaration(n) && n.name?.text === name) found = n;
  });
  return found;
}

/** Calls to `liveMrrDetail(` in a unit, provided the file imports it from the runway model and declares no local one. */
function callsCanonicalLiveMrr(sf: ts.SourceFile, unit: ts.Node): boolean {
  let imported = false;
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!/finance\/runwayModel$/.test(st.moduleSpecifier.text)) continue;
    const b = st.importClause?.namedBindings;
    if (b && ts.isNamedImports(b) && b.elements.some((e) => e.name.text === "liveMrrDetail" && !e.propertyName)) imported = true;
  }
  let shadowed = false;
  visit(sf, (n) => {
    if ((ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && n.name && ts.isIdentifier(n.name) && n.name.text === "liveMrrDetail") shadowed = true;
  });
  let called = false;
  visit(unit, (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "liveMrrDetail") called = true;
  });
  return imported && !shadowed && called;
}

const mentionsMrr = (sf: ts.SourceFile, n: ts.Node) => /mrr/i.test(n.getText(sf));
const isZero = (n: ts.Node) => ts.isNumericLiteral(n) && Number(n.text) === 0;

/** `x.mrrCents ?? 0`, `mrr || 0`, `mrr == null ? 0 : …` — "not measured" turned into 0. */
function zeroFillsOfMrr(sf: ts.SourceFile, unit: ts.Node): string[] {
  const hits: string[] = [];
  visit(unit, (n) => {
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      isZero(n.right) &&
      mentionsMrr(sf, n.left)
    ) hits.push(n.getText(sf));
    if (ts.isConditionalExpression(n) && (isZero(n.whenTrue) || isZero(n.whenFalse)) && mentionsMrr(sf, n)) hits.push(n.getText(sf));
  });
  return hits;
}

const FORECAST_WORDS = new Set(["forecast", "forecasted", "projected", "projection", "confidence", "regression"]);

/** Fractional literals (0 < x < 1): an invented probability needs one. */
function fractionalLiterals(sf: ts.SourceFile, unit: ts.Node): string[] {
  const hits: string[] = [];
  visit(unit, (n) => {
    if (ts.isNumericLiteral(n) && Number(n.text) > 0 && Number(n.text) < 1) hits.push(n.getText(sf));
  });
  return hits;
}

// ── 1–2. The note-payments rule over the founder population ─────────────────

describe("founder surfaces — RangeMeridian MRR is never borrower note payments", () => {
  const population = founderPopulation();

  it("the population is derived, includes every named MRR surface, and is above its floor", () => {
    expect(population.length).toBeGreaterThanOrEqual(POPULATION_FLOOR);
    for (const must of [
      "server/jobs/founderWeeklyDigest.ts",
      "server/routes-founder-intelligence.ts",
      "server/agents/revenue.ts",
      ...Object.keys(NOTE_PAYMENT_READERS),
    ]) expect(population, `${must} left the population`).toContain(must);
  });

  it("every member parses into statements (a parse that reads nothing is not a clean file)", () => {
    for (const rel of population) {
      const sf = parse(rel);
      expect(sf.statements.length, `${rel} parsed to nothing`).toBeGreaterThan(0);
      expect((sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics, `${rel} did not parse`).toEqual([]);
    }
  });

  it("only allowlisted files read the payments table", () => {
    const offenders = population.filter((rel) => !(rel in NOTE_PAYMENT_READERS) && paymentReads(parse(rel)).length > 0);
    expect(
      offenders,
      "these founder-facing files read `payments` (borrower note payments, the customers' money, in dollars). " +
        "RangeMeridian MRR is liveMrrDetail(); if a surface genuinely shows customer note payments, add it to NOTE_PAYMENT_READERS with the name it shows",
    ).toEqual([]);
  });

  it("each allowlist entry still reads payments (no stale entries) and shows its stated name", () => {
    for (const [rel, { surfaceName }] of Object.entries(NOTE_PAYMENT_READERS)) {
      const sf = parse(rel);
      expect(paymentReads(sf).length, `${rel} no longer reads payments — remove it from the allowlist`).toBeGreaterThan(0);
      expect(sf.getFullText(), `${rel} no longer shows "${surfaceName}"`).toContain(surfaceName);
      expect(words(surfaceName).filter((w) => w === "mrr" || w === "arr"), "an allowlisted surface name may not be MRR/ARR").toEqual([]);
    }
  });

  it("no function that reads payments in an allowlisted file names anything MRR or ARR", () => {
    for (const rel of Object.keys(NOTE_PAYMENT_READERS)) {
      const sf = parse(rel);
      for (const read of paymentReads(sf)) {
        const unit = enclosingFunction(read);
        const bad = unitWords(unit).filter((w) => w === "mrr" || w === "arr");
        expect(bad, `${rel}: the function reading payments at "${read.getText(sf).slice(0, 60)}" labels something MRR/ARR`).toEqual([]);
      }
    }
  });
});

// ── 3–4. The MRR surfaces read liveMrrDetail; /mrr invents nothing ──────────

describe("each founder MRR surface reads the canonical liveMrrDetail()", () => {
  const intel = parse("server/routes-founder-intelligence.ts");
  const digest = parse("server/jobs/founderWeeklyDigest.ts");
  const revenueAgent = parse("server/agents/revenue.ts");

  it("the weekly digest's collector, /pulse and /mrr each call the imported liveMrrDetail()", () => {
    const collector = functionNamed(digest, "collectWeeklyData");
    const pulse = routeHandler(intel, "/pulse");
    const mrr = routeHandler(intel, "/mrr");
    expect(collector, "collectWeeklyData is gone").not.toBeNull();
    expect(pulse, "GET /pulse handler not found").not.toBeNull();
    expect(mrr, "GET /mrr handler not found").not.toBeNull();
    expect(callsCanonicalLiveMrr(digest, collector!), "the digest's MRR is not liveMrrDetail()").toBe(true);
    expect(callsCanonicalLiveMrr(intel, pulse!), "/pulse MRR is not liveMrrDetail()").toBe(true);
    expect(callsCanonicalLiveMrr(intel, mrr!), "/mrr current MRR is not liveMrrDetail()").toBe(true);
    expect(callsCanonicalLiveMrr(revenueAgent, revenueAgent), "the revenue agent's MRR is not liveMrrDetail()").toBe(true);
  });

  it("the digest's week-over-week change is mrrChangePct() and its tiles carry the list-price label", () => {
    const collector = functionNamed(digest, "collectWeeklyData")!;
    let calls = 0;
    visit(collector, (n) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "mrrChangePct") calls++;
    });
    expect(calls, "the digest computes its MRR change by hand again").toBeGreaterThan(0);
    const render = functionNamed(digest, "generateDigestEmail");
    expect(render, "generateDigestEmail is gone").not.toBeNull();
    expect(unitWords(render!).join(" ")).toContain("list price mrr label");
    expect(zeroFillsOfMrr(digest, collector), "the digest zero-fills a missing MRR").toEqual([]);
  });

  it("the /mrr history reads mrr_snapshots", () => {
    const mrr = routeHandler(intel, "/mrr")!;
    expect(unitWords(mrr)).toContain("snapshots");
    let readsSnapshots = false;
    visit(mrr, (n) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "from" && n.arguments[0]?.getText(intel) === "mrrSnapshots") readsSnapshots = true;
    });
    expect(readsSnapshots, "/mrr no longer reads .from(mrrSnapshots)").toBe(true);
  });

  const HISTORY_PATH: Array<[string, () => ts.Node | null, ts.SourceFile]> = [];
  const client = parse("client/src/components/dashboard/MRRTrajectory.tsx");
  const pure = parse("server/services/finance/mrrTrajectory.ts");
  HISTORY_PATH.push(["GET /mrr handler", () => routeHandler(intel, "/mrr"), intel]);
  HISTORY_PATH.push(["MRRTrajectory.tsx", () => client, client]);
  HISTORY_PATH.push(["mrrTrajectory.ts", () => pure, pure]);

  it("the MRR history path carries no forecast, confidence or invented fraction", () => {
    for (const [name, get, sf] of HISTORY_PATH) {
      const unit = get();
      expect(unit, `${name} not found`).not.toBeNull();
      expect(unitWords(unit!).length, `${name} read as empty`).toBeGreaterThan(20);
      expect(unitWords(unit!).filter((w) => FORECAST_WORDS.has(w)), `${name} forecasts or claims confidence`).toEqual([]);
      if (name !== "MRRTrajectory.tsx") {
        expect(fractionalLiterals(sf, unit!), `${name} holds an invented fraction`).toEqual([]);
      }
    }
  });

  it("nothing on the MRR history path turns 'not measured' into 0", () => {
    for (const [name, get, sf] of HISTORY_PATH) {
      expect(zeroFillsOfMrr(sf, get()!), `${name} zero-fills a missing MRR`).toEqual([]);
    }
  });

  it("the chart shows the list-price label and says 'not measured'", () => {
    const text = client.getFullText();
    expect(text).toMatch(/\{label\}/);
    expect(text).toContain('"not measured"');
    expect(text).toMatch(/<QueryErrorState/);
    expect(text).toMatch(/<EmptyState/);
    expect(text).toMatch(/<Skeleton/);
  });
});

// ── 5. Every other founder MRR reader is canonical ──────────────────────────

/** Every server source file — derived from the tree, not listed. */
function serverSources(): string[] {
  return walk("server").filter(isSource).map((f) => relative(ROOT, join(ROOT, f))).sort();
}

/** Measured 2026-12-18: 1,801. It may grow; it falling means the walk stopped reading. */
const SERVER_FLOOR = 1_750;

/** `resolvers.<name> = async () => { … }` in agentDataResolvers.ts. */
function resolverUnit(sf: ts.SourceFile, name: string): ts.Node | null {
  let found: ts.Node | null = null;
  visit(sf, (n) => {
    if (
      !found &&
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(n.left) &&
      n.left.expression.getText(sf) === "resolvers" &&
      n.left.name.text === name &&
      ts.isFunctionLike(n.right)
    ) found = n.right;
  });
  return found;
}

/** Keys of every object literal a unit returns. */
function returnedKeys(unit: ts.Node): Set<string> {
  const keys = new Set<string>();
  visit(unit, (n) => {
    if (!ts.isReturnStatement(n) || !n.expression || !ts.isObjectLiteralExpression(n.expression)) return;
    for (const p of n.expression.properties) {
      if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name)) keys.add(p.name.text);
    }
  });
  return keys;
}

const unwrap = (e: ts.Expression): ts.Expression => {
  let x = e;
  for (;;) {
    if (ts.isAsExpression(x) || ts.isParenthesizedExpression(x) || ts.isTypeAssertionExpression(x) || ts.isNonNullExpression(x)) x = x.expression;
    else if (ts.isAwaitExpression(x)) x = x.expression;
    else return x;
  }
};

const isForgeCall = (n: ts.Node) =>
  ts.isCallExpression(n) &&
  ts.isIdentifier(n.expression) &&
  n.expression.text === "resolveAgentData" &&
  n.arguments[0] !== undefined &&
  ts.isStringLiteral(n.arguments[0]) &&
  n.arguments[0].text === "forge_revenue";

/**
 * The names a forge_revenue result is bound to: `const x = await
 * resolveAgentData("forge_revenue")…`, the matching slot of a destructured
 * `await Promise.all([...])`, and one level of alias (`const f = x as …`).
 */
function forgeBindings(sf: ts.SourceFile): Array<{ name: string; scope: ts.Node }> {
  const out: Array<{ name: string; scope: ts.Node }> = [];
  visit(sf, (n) => {
    if (!isForgeCall(n)) return;
    // climb through .catch(…), await, parentheses and `as` to the expression's root
    let expr: ts.Node = n;
    for (;;) {
      const p = expr.parent;
      if (!p) break;
      if ((ts.isPropertyAccessExpression(p) || ts.isCallExpression(p)) && p.expression === expr) { expr = p; continue; }
      if (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p)) { expr = p; continue; }
      break;
    }
    const scope = enclosingFunction(n);
    const parent = expr.parent;
    if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      out.push({ name: parent.name.text, scope });
    } else if (parent && ts.isArrayLiteralExpression(parent)) {
      const idx = parent.elements.indexOf(expr as ts.Expression);
      let up: ts.Node = parent;
      while (up.parent && !ts.isVariableDeclaration(up.parent)) up = up.parent;
      const decl = up.parent;
      if (decl && ts.isVariableDeclaration(decl) && ts.isArrayBindingPattern(decl.name)) {
        const el = decl.name.elements[idx];
        if (el && ts.isBindingElement(el) && ts.isIdentifier(el.name)) out.push({ name: el.name.text, scope });
      }
    }
  });
  // one level of alias
  for (const b of [...out]) {
    visit(b.scope, (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = unwrap(n.initializer);
        if (ts.isIdentifier(init) && init.text === b.name) out.push({ name: n.name.text, scope: b.scope });
      }
    });
  }
  return out;
}

/** Every `x.k` / `(x as any).k` / `x["k"]` read off a forge binding. */
function forgeKeyReads(sf: ts.SourceFile): Array<{ key: string; at: string }> {
  const reads: Array<{ key: string; at: string }> = [];
  for (const { name, scope } of forgeBindings(sf)) {
    visit(scope, (n) => {
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(unwrap(n.expression)) && (unwrap(n.expression) as ts.Identifier).text === name) {
        reads.push({ key: n.name.text, at: n.getText(sf) });
      }
      if (
        ts.isElementAccessExpression(n) &&
        ts.isIdentifier(unwrap(n.expression)) &&
        (unwrap(n.expression) as ts.Identifier).text === name &&
        ts.isStringLiteral(n.argumentExpression)
      ) {
        reads.push({ key: n.argumentExpression.text, at: n.getText(sf) });
      }
    });
  }
  return reads;
}

function callsNamed(unit: ts.Node, name: string): number {
  let calls = 0;
  visit(unit, (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) calls++;
  });
  return calls;
}

describe("every founder reader of RangeMeridian MRR is liveMrrDetail()", () => {
  const servers = serverSources();

  it("(a) no server source names organizations.monthly_price_cents while the schema does not define it", () => {
    expect(servers.length, "the server walk shrank — it stopped reading files").toBeGreaterThanOrEqual(SERVER_FLOOR);
    const columnNames = Object.values(getTableColumns(organizations)).map((c) => (c as { name: string }).name);
    expect(columnNames.length, "organizations parsed to no columns").toBeGreaterThan(20);
    expect(columnNames, "subscription_tier vanished — the column probe is reading the wrong table").toContain("subscription_tier");
    if (columnNames.includes("monthly_price_cents")) return; // the column exists now: reading it is legitimate
    const offenders: string[] = [];
    for (const rel of servers) {
      const text = stripComments(readFileSync(join(ROOT, rel), "utf8"));
      expect(text.trim().length, `${rel} stripped to nothing`).toBeGreaterThan(0);
      if (/\bmonthly_price_cents\b/.test(text)) offenders.push(rel);
    }
    expect(
      offenders,
      "these files name organizations.monthly_price_cents, which the schema does not define — the query throws at runtime " +
        "(and an allSettled/catch turns that into $0). RangeMeridian MRR is liveMrrDetail()",
    ).toEqual([]);
  });

  const intel = parse("server/routes-founder-intelligence.ts");
  const resolversSf = parse("server/services/agentDataResolvers.ts");
  const bridge = parse("server/routes-founder-bridge.ts");
  const pulse = parse("server/routes-founder-pulse.ts");
  const money = parse("server/routes-founder-money.ts");
  const ceo = parse("server/services/ceoCommandBridge.ts");
  const writer = parse("server/services/aiBriefingWriter.ts");

  const READERS: Array<[string, ts.SourceFile, () => ts.Node | null]> = [
    ["forge_revenue resolver", resolversSf, () => resolverUnit(resolversSf, "forge_revenue")],
    ["GET /business-intelligence", intel, () => routeHandler(intel, "/business-intelligence")],
    ["GET /revenue-protection", intel, () => routeHandler(intel, "/revenue-protection")],
    ["GET /api/founder/bridge", bridge, () => routeHandler(bridge, "/")],
    ["GET /api/founder/pulse", pulse, () => routeHandler(pulse, "/api/founder/pulse")],
    ["GET /api/founder/money/paid-data-readiness", money, () => routeHandler(money, "/api/founder/money/paid-data-readiness")],
  ];

  it("(b) each reader calls the imported liveMrrDetail()", () => {
    for (const [name, sf, get] of READERS) {
      const unit = get();
      expect(unit, `${name} not found`).not.toBeNull();
      expect(unitWords(unit!).length, `${name} read as empty`).toBeGreaterThan(20);
      expect(callsCanonicalLiveMrr(sf, unit!), `${name} does not read MRR through liveMrrDetail()`).toBe(true);
    }
  });

  it("(b) the Bridge carries no inline re-derivation of the price table", () => {
    const text = bridge.getFullText();
    expect(text).not.toMatch(/\bmonthlyRevenueCentsFor\b/);
    expect(callsNamed(routeHandler(bridge, "/")!, "listPriceMrrHero"), "the Bridge hero is not built from snapshots").toBeGreaterThan(0);
  });

  it("(c) MRR at risk is derived or null — never a literal 0", () => {
    const unit = routeHandler(intel, "/revenue-protection")!;
    const zeros: string[] = [];
    let named = 0;
    visit(unit, (n) => {
      let nameText: string | null = null;
      let value: ts.Expression | undefined;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) { nameText = n.name.text; value = n.initializer; }
      else if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name)) { nameText = n.name.text; value = n.initializer; }
      else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) { nameText = n.left.text; value = n.right; }
      if (!nameText || !/mrrAtRisk/i.test(nameText)) return;
      named++;
      if (value && isZero(unwrap(value))) zeros.push(n.getText(intel));
    });
    expect(named, "/revenue-protection no longer names mrrAtRisk — the probe read nothing").toBeGreaterThan(0);
    expect(zeros, "/revenue-protection sets MRR at risk to a literal 0").toEqual([]);
  });

  it("(d) a consumer of the forge resolver reads only keys the resolver returns", () => {
    const unit = resolverUnit(resolversSf, "forge_revenue")!;
    const keys = returnedKeys(unit);
    expect(keys.size, "the forge resolver's return object was not found").toBeGreaterThan(5);
    expect(keys).toContain("listPriceMrrCents");
    expect(keys).toContain("mrrLabel");

    // Cheap text prefilter (both tokens present), then the parse decides.
    const consumers = servers.filter((rel) => {
      const raw = readFileSync(join(ROOT, rel), "utf8");
      if (!raw.includes("resolveAgentData") || !raw.includes("forge_revenue")) return false;
      const sf = parse(rel);
      let hit = false;
      visit(sf, (n) => { if (!hit && isForgeCall(n)) hit = true; });
      return hit;
    });
    // Measured 2026-12-18: 4 (morning briefing, CEO bridge, chronicle, compass).
    expect(consumers.length, "fewer forge_revenue call sites than measured — the probe stopped matching").toBeGreaterThanOrEqual(4);
    for (const must of ["server/routes-founder-intelligence.ts", "server/services/ceoCommandBridge.ts"]) {
      expect(consumers).toContain(must);
      expect(forgeKeyReads(parse(must)).length, `${must}: no forge key reads found — the binding probe read nothing`).toBeGreaterThan(0);
    }
    const unknown: string[] = [];
    for (const rel of consumers) {
      for (const r of forgeKeyReads(parse(rel))) if (!keys.has(r.key)) unknown.push(`${rel}: ${r.at}`);
    }
    expect(unknown, "these read a forge_revenue key the resolver never returns — it is always undefined, and `|| 0` makes it a fake measurement").toEqual([]);
  });

  it("(e) prose and prompts render list-price MRR through describeListPriceMrr()", () => {
    const units: Array<[string, ts.Node | null]> = [
      ["CEO bridge financial summary", functionNamed(ceo, "handleFinancialSummary")],
      ["morning briefing", routeHandler(intel, "/morning-briefing")],
      ["briefing headline prompt", functionNamed(writer, "generateHeadlineInsight")],
    ];
    for (const [name, unit] of units) {
      expect(unit, `${name} not found`).not.toBeNull();
      expect(callsNamed(unit!, "describeListPriceMrr"), `${name} renders MRR without its label`).toBeGreaterThan(0);
    }
  });
});

// ── Behaviour: the pure helpers ─────────────────────────────────────────────

describe("MRR change and month bucketing", () => {
  // mrrChangePct is the digest's week-over-week MRR change and /mrr's
  // month-over-month one (pinned as called, above and below).
  it("mrrChangePct: unknown on either side, or a 0 prior, is null — never 0% or a decline", () => {
    expect(mrrChangePct(null, 10_000)).toBeNull();
    expect(mrrChangePct(10_000, null)).toBeNull();
    expect(mrrChangePct(null, null)).toBeNull();
    expect(mrrChangePct(10_000, 0)).toBeNull();
    expect(mrrChangePct(0, 0)).toBeNull();
  });

  it("mrrChangePct: a real change", () => {
    expect(mrrChangePct(11_000, 10_000)).toBeCloseTo(10);
    expect(mrrChangePct(8_000, 10_000)).toBeCloseTo(-20);
    expect(mrrChangePct(10_000, 10_000)).toBe(0);
  });

  it("the list-price label says list price and not collected", () => {
    expect(LIST_PRICE_MRR_LABEL).toMatch(/list price/i);
    expect(LIST_PRICE_MRR_LABEL).toMatch(/not collected/i);
  });

  it("trailingMonthKeys: oldest first, UTC, across a year boundary", () => {
    expect(trailingMonthKeys(new Date("2026-02-10T12:00:00Z"), 4)).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(trailingMonthKeys(new Date("2026-02-10T12:00:00Z"), 0)).toEqual(["2026-02"]);
  });

  it("monthlyMrrFromSnapshots: newest snapshot per month; a month with none is null, never 0", () => {
    const months = ["2026-01", "2026-02", "2026-03", "2026-04"];
    const out = monthlyMrrFromSnapshots(
      [
        { capturedAt: new Date("2026-01-05T00:00:00Z"), mrrCents: 1_000 },
        { capturedAt: new Date("2026-01-26T00:00:00Z"), mrrCents: 1_500 },
        { capturedAt: new Date("2026-01-12T00:00:00Z"), mrrCents: 1_200 },
        { capturedAt: new Date("2026-03-31T23:59:00Z"), mrrCents: 0 },
        { capturedAt: new Date("2025-12-30T00:00:00Z"), mrrCents: 9_999 }, // outside the window
      ],
      months,
    );
    expect(out.map((m) => m.month)).toEqual(months);
    expect(out[0]).toEqual({ month: "2026-01", mrrCents: 1_500, snapshotAt: "2026-01-26T00:00:00.000Z" });
    expect(out[1]).toEqual({ month: "2026-02", mrrCents: null, snapshotAt: null });
    // A MEASURED zero stays a zero; only an unmeasured month is null.
    expect(out[2].mrrCents).toBe(0);
    expect(out[3].mrrCents).toBeNull();
  });
});

// ── Behaviour: the routes over a fake reader ───────────────────────────────

const app = express();
app.use((req, _res, next) => {
  (req as unknown as { user: unknown }).user = { id: "founder", email: "f@example.com" };
  next();
});
app.use("/api/founder/intelligence", router);

const COUNT_ROW = { count: 0, total: 0, active: 0, paying: 0, c: 0 };

describe("GET /api/founder/intelligence/pulse and /mrr — behaviour", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-04-15T12:00:00Z"));
    h.tables.length = 0;
    h.live = async () => ({ cents: 123_400, payingOrgs: 3, basis: "list_price" });
    h.rowsFor = (t) => {
      if (t === payments) return [{ total: "999999.00" }];
      if (t === mrrSnapshots) {
        return [
          { capturedAt: new Date("2026-02-07T00:00:00Z"), mrrCents: 90_000 },
          { capturedAt: new Date("2026-02-28T00:00:00Z"), mrrCents: 100_000 },
          { capturedAt: new Date("2026-04-04T00:00:00Z"), mrrCents: 120_000 },
        ];
      }
      return [COUNT_ROW];
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("/pulse MRR is liveMrrDetail() at list price, and it never reads payments", async () => {
    const res = await request(app).get("/api/founder/intelligence/pulse");
    expect(res.status).toBe(200);
    expect(res.body.revenue).toEqual({
      basis: "list_price",
      label: LIST_PRICE_MRR_LABEL,
      listPriceMrrCents: 123_400,
      listPriceArrCents: 123_400 * 12,
    });
    expect(h.tables).not.toContain(payments);
  });

  it("/pulse: an unreadable MRR is null (not measured), not $0", async () => {
    h.live = async () => {
      throw new Error("organizations unreadable");
    };
    const res = await request(app).get("/api/founder/intelligence/pulse");
    expect(res.status).toBe(200);
    expect(res.body.revenue.listPriceMrrCents).toBeNull();
    expect(res.body.revenue.listPriceArrCents).toBeNull();
  });

  it("/pulse: a failed read is an error, never an all-clear", async () => {
    h.rowsFor = () => {
      throw new Error("db down");
    };
    const res = await request(app).get("/api/founder/intelligence/pulse");
    expect(res.status).toBe(500);
    expect(res.body.pulseStatus).toBeUndefined();
  });

  it("/mrr: history is month-end snapshots, a month with none is null, and nothing is forecast", async () => {
    const res = await request(app).get("/api/founder/intelligence/mrr?months=4");
    expect(res.status).toBe(200);
    expect(res.body.basis).toBe("list_price");
    expect(res.body.label).toBe(LIST_PRICE_MRR_LABEL);
    expect(res.body.history.map((m: { month: string; mrrCents: number | null }) => [m.month, m.mrrCents])).toEqual([
      ["2026-01", null],
      ["2026-02", 100_000],
      ["2026-03", null],
      ["2026-04", 120_000],
    ]);
    expect(res.body.forecast).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/confidence|forecast|projected/i);
    expect(res.body.summary).toEqual({
      currentMrrCents: 123_400,
      currentArrCents: 123_400 * 12,
      prevMonthMrrCents: null, // March had no snapshot: not measured
      momChangePct: null,
      monthsMeasured: 2,
      snapshotHistoryReadable: true,
    });
    expect(h.tables).toContain(mrrSnapshots);
    expect(h.tables).not.toContain(payments);
  });

  it("/mrr: an unreadable snapshot history is every month null, never 0", async () => {
    const base = h.rowsFor;
    h.rowsFor = (t) => {
      if (t === mrrSnapshots) throw new Error("mrr_snapshots missing");
      return base(t);
    };
    const res = await request(app).get("/api/founder/intelligence/mrr?months=3");
    expect(res.status).toBe(200);
    expect(res.body.history.every((m: { mrrCents: number | null }) => m.mrrCents === null)).toBe(true);
    expect(res.body.summary.snapshotHistoryReadable).toBe(false);
    expect(res.body.summary.monthsMeasured).toBe(0);
    expect(res.body.summary.currentMrrCents).toBe(123_400);
  });
});
