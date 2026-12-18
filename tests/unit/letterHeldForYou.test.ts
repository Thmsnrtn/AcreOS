/**
 * What the system held for the founder reaches the founder (self-operation S3
 * follow-up).
 *
 * founderAway.ts documented "THE LETTER calls this" for awayStatus() and
 * heldForFounder(), and nothing in the Letter did: the only reader was the
 * Decisions door, whose banner was gated on a posture that a founder request
 * can never read as away (requireClerkMFA records the request as activity
 * first; see letterHeldForYouRender.test.tsx). This pins ONE projection,
 * heldForYouLines(), rendered by the Letter, the Decisions door and the 7am
 * briefing email, so the three cannot disagree, and that a failed held read
 * never reads as "nothing held".
 *
 *   1. PROJECTION: counts, rows, the posture sentence only when away, the
 *      row cap, and not-measured honesty.
 *   2. ADOPTION: the route serves awayStatus() + heldForFounder()
 *      founder-only; the Letter section, the Decisions door and the email
 *      render heldForYouLines(); the Letter home mounts the section.
 *   3. POPULATION: every server/client file that names the endpoint is found
 *      by a string-literal parse and must consume the canonical functions.
 *   4. BEHAVIOUR: the email paragraph is exactly the shared sentences, and the
 *      email (not a founder request) is where "you've been away" can appear.
 *
 * Predicates are TypeScript parses, so a comment naming a function can
 * neither satisfy nor trip them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import {
  computeAwayStatus,
  heldForYouLines,
  type AwayStatus,
  type HeldForFounder,
  type HeldItem,
} from "../../shared/decisions/awayPosture";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The population block walks server/ and client/src (repoSweepsDeclareTheirBudget.test.ts).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const ENDPOINT = "/api/founder/letter/held";
const SHARED = "shared/decisions/awayPosture.ts";
const READER = "server/services/founderAway.ts";

// ── 1. Projection ─────────────────────────────────────────────────────────

/** The cap heldForYouLines() names before "…and N more" (module-private there). */
const HELD_LINES_MAX_ROWS = 5;

const NOW = Date.parse("2026-12-18T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const PRESENT: AwayStatus = computeAwayStatus({ route: new Date(NOW - 1000) }, 3, NOW);
const AWAY: AwayStatus = computeAwayStatus({ route: new Date(NOW - 5 * DAY) }, 3, NOW);

const item = (i: number, over: Partial<HeldItem> = {}): HeldItem => ({
  id: i,
  itemType: "lead_followup",
  recommendedActionLabel: `Action ${i}`,
  heldAt: "2026-12-16T09:00:00Z",
  heldBy: "autonomous_executor",
  reason: "away",
  ...over,
});
const held = (n: number): HeldForFounder => ({ count: n, items: Array.from({ length: n }, (_, i) => item(i + 1)) });

describe("projection: heldForYouLines", () => {
  it("lists held cards while the founder is present (not gated on the live posture)", () => {
    expect(PRESENT.away).toBe(false);
    const l = heldForYouLines(PRESENT, held(2));
    expect(l.headline).toBe("2 decisions are held for you: the system waited for your sign-off instead of acting.");
    expect(l.rows).toEqual([
      "Lead followup — Action 1 (held 2026-12-16)",
      "Lead followup — Action 2 (held 2026-12-16)",
    ]);
  });

  it("adds the posture sentence only when really away", () => {
    expect(AWAY.away).toBe(true);
    const away = heldForYouLines(AWAY, held(1));
    expect(away.headline).toBe(`${AWAY.summary} 1 decision is held for you: the system waited for your sign-off instead of acting.`);
    expect(away.headline).toMatch(/^You've been away 5 days/);
    expect(heldForYouLines(PRESENT, held(1)).headline).not.toMatch(/away/);
  });

  it("caps the named rows and counts the rest", () => {
    const l = heldForYouLines(PRESENT, held(HELD_LINES_MAX_ROWS + 3));
    expect(l.rows).toHaveLength(HELD_LINES_MAX_ROWS + 1);
    expect(l.rows[HELD_LINES_MAX_ROWS]).toBe("…and 3 more in Decisions.");
    expect(l.headline).toMatch(/^8 decisions are held/);
  });

  it("nothing held is one line", () => {
    expect(heldForYouLines(PRESENT, { count: 0, items: [] })).toEqual({ headline: "Nothing is held for you.", rows: [] });
  });

  it("a failed held read is not measured, never 'nothing held'", () => {
    const l = heldForYouLines(PRESENT, null);
    expect(l.headline).toBe("Held for you: not measured — the held-queue read failed.");
    expect(l.rows).toEqual([]);
    expect(l.headline).not.toMatch(/nothing/i);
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

describe("adoption: the Letter, the Decisions door and the email consume the canonical readers and projection", () => {
  const ROUTE = "server/routes-founder-customer-outcomes.ts";

  it("the route serves awayStatus() + heldForFounder(), signed-in founders only", () => {
    expect(routeGuards(ROUTE)).toEqual(["isAuthenticated", "requireFounder"]);
    const imported = importsFrom(ROUTE, READER);
    expect(imported).toContain("awayStatus");
    expect(imported).toContain("heldForFounder");
    expect(callsTo(ROUTE)).toContain("awayStatus");
    expect(callsTo(ROUTE)).toContain("heldForFounder");
  });

  it("the route module is mounted", () => {
    expect(callsTo("server/routes.ts")).toContain("registerFounderCustomerOutcomeRoutes");
  });

  it.each([
    ["the Letter section", "client/src/components/founder/LetterHeldForYou.tsx"],
    ["the Decisions door", "client/src/components/founder/DecisionDefaultsSection.tsx"],
    ["the 7am briefing email", "server/services/founderBriefing.ts"],
  ])("%s renders heldForYouLines()", (_label, rel) => {
    expect(importsFrom(rel, SHARED)).toContain("heldForYouLines");
    expect(callsTo(rel)).toContain("heldForYouLines");
  });

  it("the briefing reads the canonical readers", () => {
    const imported = importsFrom("server/services/founderBriefing.ts", READER);
    expect(imported).toContain("awayStatus");
    expect(imported).toContain("heldForFounder");
  });

  it("the Letter home mounts the section", () => {
    expect(jsxElements("client/src/pages/founder/home.tsx")).toContain("LetterHeldForYou");
  });
});

describe("population: every surface that names the held endpoint", () => {
  const serverFiles = listSources("server").filter((f) => stringLiterals(f).has(ENDPOINT));
  const clientFiles = listSources("client/src").filter((f) => stringLiterals(f).has(ENDPOINT));

  it("finds the population (vacuity floor)", () => {
    expect(listSources("server").length).toBeGreaterThan(500);
    expect(listSources("client/src").length).toBeGreaterThan(300);
    expect(serverFiles.length).toBeGreaterThanOrEqual(1);
    expect(clientFiles.length).toBeGreaterThanOrEqual(1);
  });

  it("every server file that serves it calls heldForFounder", () => {
    for (const f of serverFiles) expect(callsTo(f), f).toContain("heldForFounder");
  });

  it("every client file that fetches it renders heldForYouLines (no surface states its own count)", () => {
    for (const f of clientFiles) expect(callsTo(f), f).toContain("heldForYouLines");
  });
});

// ── 4. Behaviour: the email states exactly the shared sentences ──────────

const h = vi.hoisted(() => ({
  sent: [] as Array<{ key: string; data: { briefingParagraphs: string[] } }>,
  away: null as null | (() => Promise<unknown>),
  held: null as null | ((since: string | null) => Promise<unknown>),
  heldSince: [] as Array<string | null>,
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
  readNightlySelfTest: async () => ({ status: "not_measured", reason: "not under test" }),
}));
vi.mock("../../server/services/founderAway", () => ({
  awayStatus: () => h.away!(),
  heldForFounder: (since: string | null) => {
    h.heldSince.push(since);
    return h.held!(since);
  },
}));

describe("behaviour: the briefing email carries the held sentences verbatim", () => {
  const prev = { one: process.env.FOUNDER_EMAIL, many: process.env.FOUNDER_EMAILS };
  beforeEach(() => {
    process.env.FOUNDER_EMAIL = "founder@example.test";
    delete process.env.FOUNDER_EMAILS;
    h.sent.length = 0;
    h.heldSince.length = 0;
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

  it("away: the email says so and lists what was held since the last activity", async () => {
    const reading = held(2);
    h.away = async () => AWAY;
    h.held = async () => reading;
    const paras = await send();
    const l = heldForYouLines(AWAY, reading);
    expect(paras).toContain([l.headline, ...l.rows].join(" "));
    expect(paras.join("\n")).toContain("You've been away 5 days");
    expect(h.heldSince).toEqual([AWAY.lastActivityAt]);
  });

  it("present: every held card still pending, no away sentence", async () => {
    h.away = async () => PRESENT;
    h.held = async () => held(1);
    const paras = await send();
    expect(paras).toContain("1 decision is held for you: the system waited for your sign-off instead of acting. Lead followup — Action 1 (held 2026-12-16)");
    expect(h.heldSince).toEqual([null]);
  });

  it("a failed held read is not measured in the email", async () => {
    h.away = async () => PRESENT;
    h.held = async () => null;
    const paras = await send();
    expect(paras).toContain("Held for you: not measured — the held-queue read failed.");
  });

  it("a reader that throws is not measured: the briefing still goes out", async () => {
    h.away = async () => {
      throw new Error("boom");
    };
    h.held = async () => held(1);
    const paras = await send();
    expect(paras).toContain("Held for you: not measured — the away and held-queue reads failed this morning.");
  });
});
