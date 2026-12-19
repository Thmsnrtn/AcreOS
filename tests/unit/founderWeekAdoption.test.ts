/**
 * The founder-week projection is CANONICAL only if the real surfaces consume
 * it (CLAUDE.md: "a canonical function with zero production callers is not
 * canonical"). This file pins three things:
 *
 *   1. ADOPTION — the Letter route and the 7am briefing both call
 *      computeFounderWeek() from server/services/founder/founderWeek.ts; that
 *      module calls projectFounderWeek(); the Letter component and the
 *      briefing both render founderWeekLines(); the Letter home mounts the
 *      section; the Story strip's send counter reads the same release predicate.
 *   2. POPULATION — every file under server/ or client/src that names the
 *      Letter-week endpoint is found by a string-literal parse (not a list
 *      written here), and each must consume the canonical function: a second
 *      surface that fetched the endpoint and rendered its own numbers, or a
 *      second route that served it from its own query, fails here.
 *   3. BEHAVIOUR — the briefing email's outcome and founder-load paragraphs are
 *      byte-identical to founderWeekLines() over the report computeFounderWeek
 *      returned (so the email and the Letter say the same words), activity is
 *      confined to the labelled system-health paragraph, and an unreadable
 *      week is "not measured" — never zeros.
 *
 * Predicates are TypeScript PARSES, so a comment that names a function (or
 * records its removal) can never satisfy or trip them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import {
  founderWeekLines,
  projectFounderWeek,
  type FounderWeekFacts,
  type FounderWeekReport,
} from "../../shared/outcomes/founderWeek";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// This gate walks the whole repository for callers, so it declares the sweep
// budget (repoSweepsDeclareTheirBudget.test.ts).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const ENDPOINT = "/api/founder/letter/week";
const CANONICAL_SERVER = "server/services/founder/founderWeek.ts";
const CANONICAL_SHARED = "shared/outcomes/founderWeek.ts";

function parse(rel: string): ts.SourceFile {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
}

/** Resolve an import specifier to a repo-relative path (handles @shared/ and relative). */
function resolveSpecifier(fromRel: string, spec: string): string {
  if (spec.startsWith("@shared/")) return `shared/${spec.slice("@shared/".length)}.ts`;
  if (spec.startsWith("@/")) return `client/src/${spec.slice(2)}`;
  const abs = path.resolve(path.dirname(path.join(ROOT, fromRel)), spec);
  return `${path.relative(ROOT, abs)}.ts`;
}

/** Names imported from a given canonical file. */
function importsFrom(rel: string, canonical: string): Set<string> {
  const names = new Set<string>();
  const sf = parse(rel);
  walk(sf, (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      if (resolveSpecifier(rel, n.moduleSpecifier.text) !== canonical) return;
      const nb = n.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) names.add((e.propertyName ?? e.name).text);
    }
    // dynamic import("…") of the canonical module
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const a = n.arguments[0];
      if (a && ts.isStringLiteral(a) && resolveSpecifier(rel, a.text) === canonical) names.add("*dynamic*");
    }
  });
  return names;
}

/** Identifiers called as functions anywhere in the file (`f(…)` or `x.f(…)`). */
function callsTo(rel: string): Set<string> {
  const called = new Set<string>();
  walk(parse(rel), (n) => {
    if (!ts.isCallExpression(n)) return;
    const e = n.expression;
    if (ts.isIdentifier(e)) called.add(e.text);
    else if (ts.isPropertyAccessExpression(e)) called.add(e.name.text);
  });
  return called;
}

function stringLiterals(rel: string): Set<string> {
  const out = new Set<string>();
  walk(parse(rel), (n) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.add(n.text);
  });
  return out;
}

function jsxElements(rel: string): Set<string> {
  const out = new Set<string>();
  walk(parse(rel), (n) => {
    if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) out.add(n.tagName.getText());
  });
  return out;
}

function listSources(dirRel: string): string[] {
  const out: string[] = [];
  const recur = (d: string) => {
    for (const ent of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      const rel = `${d}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name === "node_modules" || ent.name === "__tests__" || ent.name === "__mocks__") continue;
        recur(rel);
      } else if (/\.(ts|tsx)$/.test(ent.name) && !/\.(test|spec)\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".d.ts")) {
        out.push(rel);
      }
    }
  };
  recur(dirRel);
  return out;
}

describe("adoption — the real surfaces consume the canonical projection", () => {
  it("the canonical server module computes nothing itself: it calls projectFounderWeek", () => {
    expect(importsFrom(CANONICAL_SERVER, CANONICAL_SHARED)).toContain("projectFounderWeek");
    expect(callsTo(CANONICAL_SERVER)).toContain("projectFounderWeek");
  });

  it.each([
    ["the Letter route", "server/routes-founder-customer-outcomes.ts"],
    ["the 7am briefing email", "server/services/founderBriefing.ts"],
  ])("%s calls computeFounderWeek from the canonical module", (_label, rel) => {
    expect(importsFrom(rel, CANONICAL_SERVER)).toContain("computeFounderWeek");
    expect(callsTo(rel)).toContain("computeFounderWeek");
  });

  it.each([
    ["the Letter section", "client/src/components/founder/LetterFounderWeek.tsx"],
    ["the 7am briefing email", "server/services/founderBriefing.ts"],
  ])("%s renders the shared sentences (founderWeekLines)", (_label, rel) => {
    expect(importsFrom(rel, CANONICAL_SHARED)).toContain("founderWeekLines");
    expect(callsTo(rel)).toContain("founderWeekLines");
  });

  it("the Letter home actually mounts the section", () => {
    expect(jsxElements("client/src/pages/founder/home.tsx")).toContain("LetterFounderWeek");
  });

  it("the Story strip's witnessed-send counter reads the same release predicate as founder load", () => {
    const rel = "server/services/autopilot/pendingHands.ts";
    expect(importsFrom(rel, CANONICAL_SHARED)).toContain("sendReleasedWithoutFounderTap");
    expect(callsTo(rel)).toContain("sendReleasedWithoutFounderTap");
  });
});

describe("population — every surface that names the Letter-week endpoint", () => {
  const serverFiles = listSources("server").filter((f) => stringLiterals(f).has(ENDPOINT));
  const clientFiles = listSources("client/src").filter((f) => stringLiterals(f).has(ENDPOINT));

  it("finds the population (vacuity floor: a parser that stopped matching would read as clean)", () => {
    expect(listSources("server").length).toBeGreaterThan(500);
    expect(listSources("client/src").length).toBeGreaterThan(300);
    expect(serverFiles.length).toBeGreaterThanOrEqual(1);
    expect(clientFiles.length).toBeGreaterThanOrEqual(1);
  });

  it("every server file that serves it calls computeFounderWeek", () => {
    for (const f of serverFiles) expect(callsTo(f), f).toContain("computeFounderWeek");
  });

  it("every client file that fetches it renders founderWeekLines (no surface states its own numbers)", () => {
    for (const f of clientFiles) expect(callsTo(f), f).toContain("founderWeekLines");
  });
});

// ── Behaviour: the email states exactly the shared sentences ──────────────

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const FACTS: FounderWeekFacts = {
  nowMs: NOW,
  asks: [
    { askedAt: new Date(NOW - DAY), askingAgentRole: "cmo" },
    { askedAt: new Date(NOW - 9 * DAY), askingAgentRole: "cmo" },
  ],
  decisions: [{ createdAt: new Date(NOW - 2 * DAY), itemType: "critical_alert", status: "pending", resolvedBy: null, sourceTicketId: null }],
  sends: [],
  supportEscalations: [{ ticketId: 7, createdAt: new Date(NOW - 3 * DAY), category: "billing" }],
  appeals: [],
  supportResolved: [],
  supportEscalationCards: [],
  subscriptionEvents: [
    { createdAt: new Date(NOW - DAY), eventType: "change", fromTier: "free", toTier: "pro" },
    { createdAt: new Date(NOW - 2 * DAY), eventType: "cancel", fromTier: "starter", toTier: null },
  ],
  mrrNow: { cents: 420_00, payingOrgs: 3, basis: "list_price" },
  mrrSnapshots: [{ capturedAt: new Date(NOW - 7 * DAY), mrrCents: 320_00, payingOrgs: 2 }],
  dealsClosed: [{ closedAt: new Date(NOW - DAY), organizationId: 987001 }],
  notePayments: [],
};

const h = vi.hoisted(() => ({
  sent: [] as Array<{ key: string; data: { briefingParagraphs: string[]; stats?: Record<string, string | number> } }>,
  week: null as null | (() => Promise<FounderWeekReport>),
}));

vi.mock("../../server/db", () => {
  const chain = (rows: unknown[]) => {
    const p: Record<string, unknown> = {};
    p.from = () => p;
    p.where = () => p;
    p.limit = () => Promise.resolve(rows);
    p.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej);
    return p;
  };
  return {
    db: {
      select: () => chain([]),
      insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }),
    },
  };
});
vi.mock("../../server/services/emailRegistry", () => ({
  sendRegisteredEmail: async (key: string, data: { briefingParagraphs: string[]; stats?: Record<string, string | number> }) => {
    h.sent.push({ key, data });
  },
}));
vi.mock("../../server/services/jobSupervisor", () => ({
  jobSupervisor: { getSummary: () => ({ healthy: 4, degraded: 1, failed: 0, unknown: 2 }) },
}));
vi.mock("../../server/services/systemActivityLogger", () => ({ logActivity: async () => undefined }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
vi.mock("../../server/services/aiSpendGuard", () => ({ meteredChatCompletion: async () => ({ choices: [] }) }));
vi.mock("../../server/services/vendorCredentialExpiry", () => ({
  imminentCredentialExpiries: () => [],
  EXPIRY_PAGE_THRESHOLDS: [],
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/founder/founderWeek", () => ({
  computeFounderWeek: () => h.week!(),
}));
// The briefing also reads last night's self-test from GitHub; keep this suite
// off the network (letterNightlySelfTest.test.ts pins that paragraph).
vi.mock("../../server/services/founder/nightlySelfTest", () => ({
  readNightlySelfTest: async () => ({ status: "not_measured", reason: "not under test" }),
}));

describe("behaviour — the briefing email states the shared sentences, activity labelled", () => {
  const prev = { one: process.env.FOUNDER_EMAIL, many: process.env.FOUNDER_EMAILS };
  beforeEach(() => {
    process.env.FOUNDER_EMAIL = "founder@example.test";
    delete process.env.FOUNDER_EMAILS;
    h.sent.length = 0;
    vi.resetModules();
  });
  afterEach(() => {
    if (prev.one === undefined) delete process.env.FOUNDER_EMAIL;
    else process.env.FOUNDER_EMAIL = prev.one;
    if (prev.many !== undefined) process.env.FOUNDER_EMAILS = prev.many;
  });

  it("outcome and founder-load paragraphs are founderWeekLines() over computeFounderWeek()'s report, verbatim", async () => {
    const report = projectFounderWeek(FACTS);
    h.week = async () => report;
    const { sendDailyBriefing } = await import("../../server/services/founderBriefing");
    await sendDailyBriefing();

    expect(h.sent).toHaveLength(1);
    const { briefingParagraphs: paras, stats } = h.sent[0].data;
    const lines = founderWeekLines(report);
    expect(paras).toContain(`Outcomes, last 7 days: ${lines.outcomes.join(" ")}`);
    expect(paras).toContain(`Founder load, last 7 days: ${[...lines.load, `Biggest causes: ${lines.causes.join("; ")}.`].join(" ")}`);
    // The concrete numbers really flowed (not a vacuous empty report).
    expect(lines.outcomes[0]).toBe("New paying customers: 1 this week (last week 0).");
    expect(lines.load[0]).toBe("The business needed you 3 times this week (last week 1).");
    expect(lines.load[1]).toContain("1 across 3 paying customers");

    expect(stats).toEqual({
      "New paying (7d)": 1,
      "Customers lost (7d)": 1,
      "Founder touches (7d)": "3",
      "Unresolved alerts": 0,
    });

    // Activity lives ONLY in the labelled system-health paragraph.
    const activity = paras.filter((p) => /background task|jobs? \d+ healthy/i.test(p));
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatch(/^System health \(activity, not outcomes\):/);
    expect(Object.keys(stats!).join(" ")).not.toMatch(/task|job|run/i);
  });

  it("an unreadable week is NOT MEASURED in the email — never zeros", async () => {
    h.week = async () => {
      throw new Error("db down");
    };
    const { sendDailyBriefing } = await import("../../server/services/founderBriefing");
    await sendDailyBriefing();
    const { briefingParagraphs: paras, stats } = h.sent[0].data;
    expect(paras).toContain("Outcomes, last 7 days: not measured — the outcome reads failed this morning.");
    expect(paras).toContain("Founder load, last 7 days: not measured — the reads failed this morning.");
    expect(stats!["New paying (7d)"]).toBe("n/m");
    expect(stats!["Customers lost (7d)"]).toBe("n/m");
    expect(stats!["Founder touches (7d)"]).toBe("n/m");
  });

  it("without a model the narrative claims nothing it did not read (no 'all healthy', no 'no action required')", async () => {
    h.week = async () => projectFounderWeek(FACTS);
    const { sendDailyBriefing } = await import("../../server/services/founderBriefing");
    await sendDailyBriefing();
    const text = h.sent[0].data.briefingParagraphs.join("\n");
    expect(text).not.toMatch(/No manual action required|jobs are healthy|running smoothly|Pax has been notified/i);
  });
});
