/**
 * The nightly five-vertical self-test reaches the founder (self-operation S2
 * follow-up to S4).
 *
 * readNightlySelfTest() landed with one production caller — the nightly
 * workflow's own report job — so the founder never saw whether the product
 * worked last night unless they opened GitHub. "A canonical function with zero
 * production callers is not canonical": this pins that the Letter AND the 7am
 * briefing email both consume it, through ONE projection
 * (nightlySelfTestLines), so the two cannot disagree, and that a reading that
 * could not be taken never reads as a pass.
 *
 *   1. PROJECTION — counts, failures first, stale and not-measured honesty.
 *   2. ADOPTION — the route serves readNightlySelfTest() founder-only; the
 *      Letter section and the email render nightlySelfTestLines(); the Letter
 *      home mounts the section.
 *   3. POPULATION — every server/client file that names the endpoint is found
 *      by a string-literal parse and must consume the canonical functions.
 *   4. BEHAVIOUR — the email paragraph is exactly the shared sentences.
 *
 * Predicates are TypeScript parses, so a comment naming a function can
 * neither satisfy nor trip them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import {
  nightlySelfTestLines,
  type NightlySelfTestReading,
  type NightlyWalkVerdict,
} from "../../shared/evidence/nightlySelfTest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The population block walks server/ and client/src (repoSweepsDeclareTheirBudget.test.ts).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const ENDPOINT = "/api/founder/letter/self-test";
const SHARED = "shared/evidence/nightlySelfTest.ts";
const READER = "server/services/founder/nightlySelfTest.ts";

// ── 1. Projection ─────────────────────────────────────────────────────────

const verdict = (over: Partial<NightlyWalkVerdict> & Pick<NightlyWalkVerdict, "specId" | "verdict">): NightlyWalkVerdict => ({
  vertical: over.specId,
  failingStep: null,
  notRun: [],
  needsOperatorInput: [],
  reason: "ok",
  runAt: "2026-12-18T05:00:00Z",
  recordPath: null,
  ...over,
});

const RUN = { id: 4242, url: "https://github.com/o/r/actions/runs/4242", event: "schedule", conclusion: "failure", createdAt: "2026-12-18T05:00:00Z" };

function measured(verticals: NightlyWalkVerdict[], stale = false): NightlySelfTestReading {
  return {
    status: "measured",
    run: RUN,
    verticals,
    counts: {
      pass: verticals.filter((v) => v.verdict === "PASS").length,
      partial: verticals.filter((v) => v.verdict === "PARTIAL").length,
      fail: verticals.filter((v) => v.verdict === "FAIL").length,
    },
    stale,
  };
}

const MIXED = measured([
  verdict({ specId: "land", vertical: "Land", verdict: "PASS" }),
  verdict({ specId: "notes", vertical: "Notes", verdict: "PARTIAL", failingStep: "esign", needsOperatorInput: ["signerEmail"], reason: "the e-sign rail is manual" }),
  verdict({ specId: "tax", vertical: "Tax", verdict: "FAIL", failingStep: "bid-import", reason: "HTTP 500 on import" }),
  verdict({ specId: "wholesale", vertical: "Wholesale", verdict: "PASS" }),
]);

describe("projection — nightlySelfTestLines", () => {
  it("counts every verdict and puts failures first", () => {
    const l = nightlySelfTestLines(MIXED);
    expect(l.headline).toBe("Nightly self-test (run of 2026-12-18): 2 of 4 vertical(s) passed end to end, 1 partial, 1 failed.");
    expect(l.rows).toEqual([
      "Tax: FAILED at bid-import. HTTP 500 on import",
      "Notes: partial — stopped at esign (needs an operator for signerEmail). the e-sign rail is manual",
      "Land: passed end to end.",
      "Wholesale: passed end to end.",
    ]);
    expect(l.allPassed).toBe(false);
  });

  it("all passed on a fresh run is the only allPassed", () => {
    const all = [verdict({ specId: "land", verdict: "PASS" }), verdict({ specId: "tax", verdict: "PASS" })];
    expect(nightlySelfTestLines(measured(all)).allPassed).toBe(true);
    const stale = nightlySelfTestLines(measured(all, true));
    expect(stale.allPassed).toBe(false);
    expect(stale.headline).toMatch(/stale: a self-test that stopped running has not passed\.$/);
  });

  it("a FAIL that never started names the start, not null", () => {
    const l = nightlySelfTestLines(measured([verdict({ specId: "bh", vertical: "Buy-and-Hold", verdict: "FAIL", reason: "no record" })]));
    expect(l.rows).toEqual(["Buy-and-Hold: FAILED at the start (the walk never ran). no record"]);
  });

  it("not measured says so, lists nothing and never reads as a pass", () => {
    const l = nightlySelfTestLines({ status: "not_measured", reason: "GitHub is not connected" });
    expect(l.headline).toBe("Nightly self-test: not measured — GitHub is not connected");
    expect(l.rows).toEqual([]);
    expect(l.allPassed).toBe(false);
    expect(l.headline).not.toMatch(/pass/i);
  });

  it("a reason cannot break a line (control characters collapse)", () => {
    const l = nightlySelfTestLines(measured([verdict({ specId: "tax", verdict: "FAIL", failingStep: "x", reason: "a\nb\rc" })]));
    expect(l.rows[0]).not.toMatch(/[\r\n]/);
  });
});

// ── 2/3. Adoption + population (parses, not substring scans) ─────────────

function parse(rel: string): ts.SourceFile {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}
function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
}
function resolveSpecifier(fromRel: string, spec: string): string {
  if (spec.startsWith("@shared/")) return `shared/${spec.slice("@shared/".length)}.ts`;
  if (spec.startsWith("@/")) return `client/src/${spec.slice(2)}`;
  const abs = path.resolve(path.dirname(path.join(ROOT, fromRel)), spec);
  return `${path.relative(ROOT, abs)}.ts`;
}
function importsFrom(rel: string, canonical: string): Set<string> {
  const names = new Set<string>();
  walk(parse(rel), (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && resolveSpecifier(rel, n.moduleSpecifier.text) === canonical) {
      const nb = n.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) names.add((e.propertyName ?? e.name).text);
    }
  });
  return names;
}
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

/** The middleware identifiers passed to app.get(ENDPOINT, …), in order. */
function routeGuards(rel: string): string[] | null {
  let found: string[] | null = null;
  walk(parse(rel), (n) => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || n.expression.name.text !== "get") return;
    const [first, ...rest] = n.arguments;
    if (!first || !ts.isStringLiteral(first) || first.text !== ENDPOINT) return;
    found = rest.filter(ts.isIdentifier).map((i) => i.text);
  });
  return found;
}

describe("adoption — the Letter and the email consume the canonical reader and projection", () => {
  const ROUTE = "server/routes-founder-customer-outcomes.ts";

  it("the route serves readNightlySelfTest(), signed-in founders only", () => {
    expect(routeGuards(ROUTE)).toEqual(["isAuthenticated", "requireFounder"]);
    expect(importsFrom(ROUTE, READER)).toContain("readNightlySelfTest");
    expect(callsTo(ROUTE)).toContain("readNightlySelfTest");
  });

  it("the route module is mounted", () => {
    expect(callsTo("server/routes.ts")).toContain("registerFounderCustomerOutcomeRoutes");
  });

  it.each([
    ["the Letter section", "client/src/components/founder/LetterSelfTest.tsx"],
    ["the 7am briefing email", "server/services/founderBriefing.ts"],
  ])("%s renders nightlySelfTestLines()", (_label, rel) => {
    expect(importsFrom(rel, SHARED)).toContain("nightlySelfTestLines");
    expect(callsTo(rel)).toContain("nightlySelfTestLines");
  });

  it("the briefing reads the canonical reader", () => {
    expect(importsFrom("server/services/founderBriefing.ts", READER)).toContain("readNightlySelfTest");
    expect(callsTo("server/services/founderBriefing.ts")).toContain("readNightlySelfTest");
  });

  it("the Letter home mounts the section", () => {
    expect(jsxElements("client/src/pages/founder/home.tsx")).toContain("LetterSelfTest");
  });
});

describe("population — every surface that names the self-test endpoint", () => {
  const serverFiles = listSources("server").filter((f) => stringLiterals(f).has(ENDPOINT));
  const clientFiles = listSources("client/src").filter((f) => stringLiterals(f).has(ENDPOINT));

  it("finds the population (vacuity floor)", () => {
    expect(listSources("server").length).toBeGreaterThan(500);
    expect(listSources("client/src").length).toBeGreaterThan(300);
    expect(serverFiles.length).toBeGreaterThanOrEqual(1);
    expect(clientFiles.length).toBeGreaterThanOrEqual(1);
  });

  it("every server file that serves it calls readNightlySelfTest", () => {
    for (const f of serverFiles) expect(callsTo(f), f).toContain("readNightlySelfTest");
  });

  it("every client file that fetches it renders nightlySelfTestLines (no surface states its own verdict)", () => {
    for (const f of clientFiles) expect(callsTo(f), f).toContain("nightlySelfTestLines");
  });
});

// ── 4. Behaviour: the email states exactly the shared sentences ──────────

const h = vi.hoisted(() => ({
  sent: [] as Array<{ key: string; data: { briefingParagraphs: string[] } }>,
  reading: null as null | (() => Promise<NightlySelfTestReading>),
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
  sendRegisteredEmail: async (key: string, data: { briefingParagraphs: string[] }) => {
    h.sent.push({ key, data });
  },
}));
vi.mock("../../server/services/jobSupervisor", () => ({
  jobSupervisor: { getSummary: () => ({ healthy: 1, degraded: 0, failed: 0, unknown: 0 }) },
}));
vi.mock("../../server/services/systemActivityLogger", () => ({ logActivity: async () => undefined }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
vi.mock("../../server/services/aiSpendGuard", () => ({ meteredChatCompletion: async () => ({ choices: [] }) }));
vi.mock("../../server/services/vendorCredentialExpiry", () => ({ imminentCredentialExpiries: () => [], EXPIRY_PAGE_THRESHOLDS: [] }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/founder/founderWeek", () => ({
  computeFounderWeek: async () => {
    throw new Error("not under test");
  },
}));
vi.mock("../../server/services/founder/nightlySelfTest", () => ({
  readNightlySelfTest: () => h.reading!(),
}));

describe("behaviour — the briefing email carries the self-test sentences verbatim", () => {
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

  async function send(): Promise<string[]> {
    const { sendDailyBriefing } = await import("../../server/services/founderBriefing");
    await sendDailyBriefing();
    expect(h.sent).toHaveLength(1);
    return h.sent[0].data.briefingParagraphs;
  }

  it("a measured night is the headline then each vertical, exactly as the Letter renders it", async () => {
    h.reading = async () => MIXED;
    const paras = await send();
    const l = nightlySelfTestLines(MIXED);
    expect(paras).toContain([l.headline, ...l.rows].join(" "));
    expect(paras.join("\n")).toContain("Tax: FAILED at bid-import.");
  });

  it("an unreadable night is not measured in the email", async () => {
    h.reading = async () => ({ status: "not_measured", reason: "GitHub is not connected" });
    const paras = await send();
    expect(paras).toContain("Nightly self-test: not measured — GitHub is not connected");
  });

  it("a reader that throws is not measured — the briefing still goes out", async () => {
    h.reading = async () => {
      throw new Error("boom");
    };
    const paras = await send();
    expect(paras).toContain("Nightly self-test: not measured — the read failed this morning (boom)");
  });
});
