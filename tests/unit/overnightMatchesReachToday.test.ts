/**
 * The overnight tax-sale matches reach Today — and only the org's own.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * Since 2026-12-07 the deal machine (server/jobs/autonomousDealMachine.ts)
 * matches each org's own imported tax-sale listings against the buy box it
 * set and records the top 10 under `result.perOrgFeedstock[<orgId>]` of a
 * platform `background_jobs` row. NOTHING read that list back: the briefing
 * read only counts (and labelled the kept-match count "Total Scanned"). The
 * public landing card 02 meanwhile said "In-box leads surfaced by morning" —
 * the machine creates no leads and no surface showed the matches.
 *
 * ── WHAT THIS PINS ──────────────────────────────────────────────────────────
 *   1. THE FENCE. overnightMatchesForOrg returns the requesting org's own
 *      slice, never another org's and never the aggregate; malformed and
 *      legacy rows read as `no_run`, never as a guess. And it reads what the
 *      WRITER writes: the real runAutonomousDealMachineOnce is driven (db
 *      mocked) and its recorded result is fed to the reader, so renaming the
 *      writer's key turns this red rather than leaving the panel empty forever.
 *   2. THE ROUTE answers for the session's org only (supertest), reads the
 *      latest COMPLETED machine run, and is MOUNTED: the manifest entry plus
 *      the real `app.use(…)` in server/routes.ts, read with comments stripped
 *      (tests/helpers/stripComments.ts) so a commented-out mount is unmounted.
 *   3. TODAY renders the panel (TypeScript parse of today.tsx: a JSX element,
 *      not a mention) and the panel's query is the mounted route.
 *   4. THE CARD. Card 02's rendered sentence (the string literal, parsed) says
 *      matches wait on Today, and is tied to (2) and (3): unmount the route or
 *      remove the panel and the card test goes red.
 *   5. THE EMAIL labels the kept-match count "Matched", read from the
 *      generated HTML, not from source.
 *
 * The panel's four states are rendered in overnightMatchesPanel.test.tsx.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL } from "drizzle-orm";
import { stripComments } from "../helpers/stripComments";

const dialect = new PgDialect();
const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const h = vi.hoisted(() => ({
  orgs: [] as Array<{ id: number }>,
  matchesByOrg: {} as Record<number, unknown>,
  runResult: null as Record<string, unknown> | null,
  jobRows: [] as Array<Record<string, unknown>>,
  jobWheres: [] as unknown[],
  sessionOrgId: 0,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/orgOperating", () => ({ orgMayActFilter: () => undefined }));
vi.mock("../../server/services/paxControls", () => ({
  getPaxControls: async () => ({ stance: "ask_before_sending", paused: false, checkFailed: false }),
}));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: () => { throw new Error("nothing here sends"); } },
}));
vi.mock("../../server/services/atlasMemory", () => ({ getRelevantMemories: async () => [], formatMemoriesForContext: () => "" }));
vi.mock("../../server/services/dealMachineFeedstock", () => ({
  matchOrgTaxListings: async (orgId: number) => h.matchesByOrg[orgId] ?? { ok: false, reason: "no_buy_box" },
}));
vi.mock("../../server/services/dealFeedEngine", () => ({ generateDealFeed: async () => [] }));
vi.mock("../../server/db", () => ({
  db: {
    select: () => {
      let table = "";
      const chain: Record<string, unknown> = {};
      chain.from = (t: unknown) => {
        table = getTableName(t as never);
        return chain;
      };
      chain.where = (w: unknown) => {
        if (table === "background_jobs") h.jobWheres.push(w);
        return chain;
      };
      chain.orderBy = () => chain;
      const rows = () => (table === "organizations" ? h.orgs : table === "background_jobs" ? h.jobRows : []);
      chain.limit = async () => rows();
      chain.then = (res: (v: unknown) => unknown) => Promise.resolve(rows()).then(res);
      return chain;
    },
    insert: () => ({ values: () => ({ returning: async () => [{ id: 7 }] }) }),
    update: () => ({
      set: (v: Record<string, unknown>) => {
        h.runResult = (v.result as Record<string, unknown>) ?? h.runResult;
        return { where: async () => undefined };
      },
    }),
  },
}));

import { overnightMatchesForOrg } from "../../server/services/overnightMatches";
import { ROUTE_MANIFEST } from "../../server/routeManifest";
import overnightMatchesRouter from "../../server/routes-today-overnight-matches";

const A = 101;
const B = 202;

const match = (listingId: number, score: number, apn = `APN-${listingId}`) => ({
  listingId,
  apn,
  county: "Mohave",
  state: "AZ",
  score,
  grade: score >= 80 ? "A" : "C",
  topSignals: ["Tax Delinquent"],
  unknownSignals: ["ownership tenure", "permit activity"],
});

/** A run row's result: two orgs' slices side by side, plus the aggregate. */
const poisoned = () => ({
  orgsProcessed: 2,
  newDealsFound: 999,
  hotDealsFound: 888,
  perOrg: {
    [String(A)]: { newDealsFound: 1, hotDealsFound: 1, leadsAutoEnrolled: 0, followUpsScheduled: 0 },
    [String(B)]: { newDealsFound: 2, hotDealsFound: 0, leadsAutoEnrolled: 0, followUpsScheduled: 0 },
  },
  perOrgFeedstock: {
    [String(A)]: { buyBox: "set", listingsConsidered: 40, matches: [match(1, 91, "A-ONLY-APN")], feedOpportunities: 3 },
    [String(B)]: {
      buyBox: "set",
      listingsConsidered: 7,
      matches: [match(2, 70, "B-SECRET-APN"), match(3, 60, "B-OTHER-APN")],
      feedOpportunities: 0,
    },
  },
});

// ─────────────────────────────────────────────────────────────────────────
// 1. The fence
// ─────────────────────────────────────────────────────────────────────────
describe("overnightMatchesForOrg — one org's slice, never another's", () => {
  it("org A gets its own slice and nothing of org B's", () => {
    const a = overnightMatchesForOrg(poisoned(), A);
    expect(a).toEqual({ state: "matches", listingsConsidered: 40, matches: [match(1, 91, "A-ONLY-APN")] });
    expect(JSON.stringify(a)).not.toMatch(/B-SECRET-APN|B-OTHER-APN|999|888/);
  });

  it("org B gets its own slice and nothing of org A's", () => {
    const b = overnightMatchesForOrg(poisoned(), B);
    expect(b.state).toBe("matches");
    expect(b.matches.map((m) => m.apn)).toEqual(["B-SECRET-APN", "B-OTHER-APN"]);
    expect(JSON.stringify(b)).not.toContain("A-ONLY-APN");
  });

  it("an org with no slice reads no_run — no other slice and no aggregate is a fallback", () => {
    const c = overnightMatchesForOrg(poisoned(), 303);
    expect(c).toEqual({ state: "no_run", listingsConsidered: 0, matches: [] });
  });

  it("only the named fields are copied out of a slice", () => {
    const row = poisoned();
    const a = row.perOrgFeedstock[String(A)] as Record<string, unknown>;
    a.leakedOtherOrg = { apn: "B-SECRET-APN" };
    (a.matches as Array<Record<string, unknown>>)[0].ownerName = "Jane Owner";
    const out = overnightMatchesForOrg(row, A);
    expect(Object.keys(out).sort()).toEqual(["listingsConsidered", "matches", "state"]);
    expect(Object.keys(out.matches[0]).sort()).toEqual(
      ["apn", "county", "grade", "listingId", "score", "state", "topSignals", "unknownSignals"],
    );
    expect(JSON.stringify(out)).not.toMatch(/B-SECRET-APN|Jane Owner/);
  });

  it("the honest states: no buy box, and a buy box with nothing new", () => {
    const row = { perOrgFeedstock: { [String(A)]: { buyBox: "none", listingsConsidered: 0, matches: [] } } };
    expect(overnightMatchesForOrg(row, A)).toEqual({ state: "no_buy_box", listingsConsidered: 0, matches: [] });
    const empty = { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 12, matches: [] } } };
    expect(overnightMatchesForOrg(empty, A)).toEqual({ state: "no_matches", listingsConsidered: 12, matches: [] });
  });

  it("a legacy row (aggregate + perOrg counts, no feedstock map) reads no_run for every org", () => {
    const legacy = { newDealsFound: 999, hotDealsFound: 888, perOrg: poisoned().perOrg };
    expect(overnightMatchesForOrg(legacy, A).state).toBe("no_run");
    expect(overnightMatchesForOrg(legacy, B).state).toBe("no_run");
  });

  it.each([
    ["null", null],
    ["a string", "perOrgFeedstock"],
    ["an array", [poisoned()]],
    ["feedstock as an array", { perOrgFeedstock: [poisoned().perOrgFeedstock[String(A)]] }],
    ["slice not an object", { perOrgFeedstock: { [String(A)]: "set" } }],
    ["unknown buy-box marker", { perOrgFeedstock: { [String(A)]: { buyBox: "maybe", listingsConsidered: 1, matches: [] } } }],
    ["matches not an array", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 1, matches: {} } } }],
    ["count not a number", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: "40", matches: [] } } }],
    ["negative count", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: -1, matches: [] } } }],
    ["a match without an APN", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 1, matches: [{ ...match(1, 90), apn: "" }] } } }],
    ["a match with a non-numeric score", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 1, matches: [{ ...match(1, 90), score: "90" }] } } }],
    ["a match scored past 100", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 1, matches: [{ ...match(1, 90), score: 140 }] } } }],
    ["a match with non-string signals", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 1, matches: [{ ...match(1, 90), unknownSignals: [1] }] } } }],
    ["one good and one bad match", { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 2, matches: [match(1, 90), { listingId: 2 }] } } }],
  ])("malformed (%s) reads no_run, never a partial list", (_label, row) => {
    expect(overnightMatchesForOrg(row, A)).toEqual({ state: "no_run", listingsConsidered: 0, matches: [] });
  });

  it("never returns more than the 10 matches a run keeps", () => {
    const many = Array.from({ length: 14 }, (_, i) => match(i + 1, 90 - i));
    const row = { perOrgFeedstock: { [String(A)]: { buyBox: "set", listingsConsidered: 14, matches: many } } };
    expect(overnightMatchesForOrg(row, A).matches).toHaveLength(10);
  });
});

describe("the reader reads what the overnight run writes", () => {
  beforeEach(() => {
    h.orgs = [{ id: 11 }, { id: 12 }];
    h.matchesByOrg = { 11: { ok: true, considered: 4, matches: [match(1, 91), match(2, 70)] } };
    h.runResult = null;
  });

  it("drives the real runAutonomousDealMachineOnce and reads each org's slice back", async () => {
    const { runAutonomousDealMachineOnce } = await import("../../server/jobs/autonomousDealMachine");
    await runAutonomousDealMachineOnce({ source: "test" });
    expect(h.runResult, "the run recorded a result").toBeTruthy();
    expect(overnightMatchesForOrg(h.runResult, 11)).toEqual({
      state: "matches",
      listingsConsidered: 4,
      matches: [match(1, 91), match(2, 70)],
    });
    expect(overnightMatchesForOrg(h.runResult, 12)).toEqual({ state: "no_buy_box", listingsConsidered: 0, matches: [] });
    expect(overnightMatchesForOrg(h.runResult, 13).state).toBe("no_run");
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 2. The route: behaviour, then mounting
// ─────────────────────────────────────────────────────────────────────────
function app() {
  const a = express();
  a.use("/api/today/overnight-matches", (req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: h.sessionOrgId };
    (req as unknown as { organizationId: number }).organizationId = h.sessionOrgId;
    next();
  }, overnightMatchesRouter);
  return a;
}

describe("GET /api/today/overnight-matches — the session's org only", () => {
  const completedAt = new Date("2026-12-18T01:07:00.000Z");
  beforeEach(() => {
    h.jobRows = [{ result: poisoned(), completedAt, scheduledFor: new Date("2026-12-18T01:00:00.000Z") }];
    h.jobWheres = [];
  });

  it("org A's request returns A's slice with the run time, and nothing of B's", async () => {
    h.sessionOrgId = A;
    const res = await request(app()).get(`/api/today/overnight-matches?organizationId=${B}&orgId=${B}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      state: "matches",
      listingsConsidered: 40,
      matches: [match(1, 91, "A-ONLY-APN")],
      runAt: completedAt.toISOString(),
    });
    expect(res.text).not.toMatch(/B-SECRET-APN|B-OTHER-APN|999|888/);
  });

  it("org B's request returns B's slice", async () => {
    h.sessionOrgId = B;
    const res = await request(app()).get("/api/today/overnight-matches");
    expect(res.body.matches.map((m: { apn: string }) => m.apn)).toEqual(["B-SECRET-APN", "B-OTHER-APN"]);
    expect(res.text).not.toContain("A-ONLY-APN");
  });

  it("reads the latest COMPLETED deal-machine run", async () => {
    h.sessionOrgId = A;
    await request(app()).get("/api/today/overnight-matches");
    expect(h.jobWheres).toHaveLength(1);
    const q = dialect.sqlToQuery(h.jobWheres[0] as SQL);
    expect(q.sql).toMatch(/"background_jobs"\."type" = \$1/);
    expect(q.sql).toMatch(/"background_jobs"\."status" = \$2/);
    expect(q.params).toEqual(["autonomous_deal_machine", "completed"]);
  });

  it("no run yet: no_run and no run time", async () => {
    h.sessionOrgId = A;
    h.jobRows = [];
    const res = await request(app()).get("/api/today/overnight-matches");
    expect(res.body).toEqual({ state: "no_run", listingsConsidered: 0, matches: [], runAt: null });
  });

  it("a run that recorded nothing for this org: no_run and no run time", async () => {
    h.sessionOrgId = 303;
    const res = await request(app()).get("/api/today/overnight-matches");
    expect(res.body).toEqual({ state: "no_run", listingsConsidered: 0, matches: [], runAt: null });
  });
});

const ROUTE_PATH = "/api/today/overnight-matches";
const ROUTE_FILE = "routes-today-overnight-matches.ts";

/** Escape every regex metacharacter (backslash included) so a literal path matches only itself. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
}

/** The real mount in server/routes.ts, comments stripped: the router identifier, or null. */
function mountedRouterIdent(routesSrc: string): string | null {
  const code = stripComments(routesSrc);
  const imp = /import\s+(\w+)\s+from\s+["']\.\/routes-today-overnight-matches["']/.exec(code);
  if (!imp) return null;
  const mount = new RegExp(
    String.raw`app\.use\(\s*["']${escapeRegExp(ROUTE_PATH)}["']\s*,\s*isAuthenticated\s*,\s*getOrCreateOrg\s*,\s*${imp[1]}\s*\)`,
  ).exec(code);
  if (!mount) return null;
  // Ahead of the /api/today mount, like the brief archive.
  const today = /app\.use\(\s*["']\/api\/today["']/.exec(code);
  if (!today || today.index < mount.index) return null;
  return imp[1];
}

/** Whether the route file registers GET "/" on its router (TypeScript parse). */
function routeFileServesGetRoot(src: string): boolean {
  const sf = ts.createSourceFile(ROUTE_FILE, src, ts.ScriptTarget.Latest, true);
  let found = false;
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.expression.getText(sf) === "router" &&
      n.expression.name.text === "get" &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      n.arguments[0].text === "/"
    ) {
      found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found && /export\s+default\s+router\b/.test(stripComments(src));
}

function routeIsMounted(): boolean {
  const entry = ROUTE_MANIFEST.find((e) => e.file === ROUTE_FILE);
  if (!entry || entry.mountPath !== ROUTE_PATH || entry.kind !== "router") return false;
  return mountedRouterIdent(read("server/routes.ts")) !== null && routeFileServesGetRoot(read(`server/${ROUTE_FILE}`));
}

describe("the route is mounted", () => {
  it("the manifest lists it at its path, and server/routes.ts really mounts it (comments stripped)", () => {
    expect(ROUTE_MANIFEST.find((e) => e.file === ROUTE_FILE)).toEqual({
      file: ROUTE_FILE,
      mountPath: ROUTE_PATH,
      kind: "router",
      export: "default",
    });
    expect(mountedRouterIdent(read("server/routes.ts"))).toBe("todayOvernightMatchesRouter");
    expect(routeFileServesGetRoot(read(`server/${ROUTE_FILE}`))).toBe(true);
  });

  it("canary: a commented-out mount does not count as a mount", () => {
    const real = read("server/routes.ts");
    const commented = real.replace(
      /(\n)(\s*)(app\.use\('\/api\/today\/overnight-matches'[^\n]*)/,
      "$1$2// $3",
    );
    expect(commented).not.toBe(real); // non-vacuous: the mount line was found and commented
    expect(mountedRouterIdent(commented)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 3. Today renders the panel, and the panel reads the route
// ─────────────────────────────────────────────────────────────────────────
function parseTsx(rel: string, src = read(rel)) {
  return ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

/** Today page: the panel is imported from its module and rendered as a JSX element. */
function todayRendersPanel(src = read("client/src/pages/today.tsx")): boolean {
  const sf = parseTsx("today.tsx", src);
  let imported = false;
  let rendered = false;
  const visit = (n: ts.Node) => {
    if (
      ts.isImportDeclaration(n) &&
      ts.isStringLiteral(n.moduleSpecifier) &&
      n.moduleSpecifier.text === "@/components/today/OvernightMatches" &&
      /\bOvernightMatches\b/.test(n.importClause?.getText(sf) ?? "")
    ) {
      imported = true;
    }
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText(sf) === "OvernightMatches") {
      rendered = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return imported && rendered;
}

/** The panel's useQuery key literals. */
function panelQueryKeys(src = read("client/src/components/today/OvernightMatches.tsx")): string[] {
  const sf = parseTsx("OvernightMatches.tsx", src);
  const keys: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && n.expression.getText(sf) === "useQuery") {
      const opts = n.arguments[0];
      if (opts && ts.isObjectLiteralExpression(opts)) {
        for (const p of opts.properties) {
          if (ts.isPropertyAssignment(p) && p.name.getText(sf) === "queryKey" && ts.isArrayLiteralExpression(p.initializer)) {
            const first = p.initializer.elements[0];
            if (first && ts.isStringLiteralLike(first)) keys.push(first.text);
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return keys;
}

describe("Today renders the overnight matches panel", () => {
  it("today.tsx imports and renders <OvernightMatches />", () => {
    expect(todayRendersPanel()).toBe(true);
  });

  it("canary: a mention in a comment is not a render", () => {
    const src = read("client/src/pages/today.tsx").replace(
      /<OvernightMatches \/>/,
      "null /* <OvernightMatches /> */",
    );
    expect(src).not.toBe(read("client/src/pages/today.tsx"));
    expect(todayRendersPanel(src)).toBe(false);
  });

  it("the panel's query is the mounted route", () => {
    expect(panelQueryKeys()).toEqual([ROUTE_PATH]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 4. Card 02 claims a surface that exists
// ─────────────────────────────────────────────────────────────────────────
/** The rendered `q` and `r` of the MECHANICS card tagged "02" (string literals, parsed). */
function card02(src = read("client/src/pages/landing/Quotes.tsx")): { q: string; r: string } | null {
  const sf = parseTsx("Quotes.tsx", src);
  let out: { q: string; r: string } | null = null;
  const visit = (n: ts.Node) => {
    if (ts.isObjectLiteralExpression(n)) {
      const props = new Map<string, string>();
      for (const p of n.properties) {
        if (ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) props.set(p.name.getText(sf), p.initializer.text);
      }
      if (props.get("tag") === "02" && props.has("q") && props.has("r")) out = { q: props.get("q")!, r: props.get("r")! };
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe("landing card 02 says what the product does, and the surface it names exists", () => {
  it("sentence 2 names Today, not leads; the surface it names is mounted and rendered", () => {
    const card = card02();
    expect(card, "card 02 was found in MECHANICS").not.toBeNull();
    expect(card!.q).toMatch(/imported tax-sale lists are matched against your buy-box overnight/i);
    expect(card!.q).toContain("Matches wait for you on Today by morning.");
    expect(card!.q).not.toMatch(/in-box|leads surfaced/i);
    expect(card!.r).toBe("Tax-sale list → Today");
    // The claim is only true while the surface exists: the route that serves
    // the org's matches is mounted, Today renders the panel, and the panel
    // reads that route.
    expect(routeIsMounted(), "the route behind 'on Today' is not mounted").toBe(true);
    expect(todayRendersPanel(), "Today does not render the panel the card names").toBe(true);
    expect(panelQueryKeys()).toEqual([ROUTE_PATH]);
  });

  it("canary: the retired wording, kept only in a comment, does not count as the card", () => {
    const src = read("client/src/pages/landing/Quotes.tsx").replace(
      'q: "Your imported',
      '// q: "In-box leads surfaced by morning."\n    q: "Your imported',
    );
    expect(card02(src)!.q).not.toMatch(/in-box/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 5. The briefing email labels the kept-match count "Matched"
// ─────────────────────────────────────────────────────────────────────────
describe("the morning briefing email", () => {
  it('labels the overnight match count "Matched", not "Total Scanned"', async () => {
    const { generateEnhancedBriefingEmail } = await import("../../server/jobs/autonomousDealMachine");
    const html = generateEnhancedBriefingEmail({
      orgId: A,
      orgName: "Org",
      recipientEmail: "owner@example.test",
      recipientName: "Owner",
      date: "Friday, December 18, 2026",
      overnightActivity: { newDealsFound: 7, hotDealsFound: 2, leadsAutoEnrolled: 0, followUpsScheduled: 0 },
      pipeline: { activeDeals: 0, dealsClosingThisWeek: 0, hotLeads: 0, leadsGoingColdToday: 0, offersAwaitingResponse: 0, totalPipelineValue: 0 },
      topActions: [],
      marketPulse: [],
      topLeadsToContact: [],
      atlasHighlights: "",
    } as Parameters<typeof generateEnhancedBriefingEmail>[0]);
    expect(html).toContain("Overnight Activity"); // non-vacuous: the block rendered
    expect(html).toMatch(/>7<\/div><div[^>]*>Matched<\/div>/);
    expect(html).not.toMatch(/Total Scanned/i);
  });

  // "Leads Added" is 0 by construction (the machine creates no leads) and the
  // follow-up engine is quarantined, so an unconditional tile printed a
  // permanent 0 as if it were the night's measurement. A tile renders only
  // when it counts something that happened; the two match counts always do.
  async function briefing(activity: { newDealsFound: number; hotDealsFound: number; leadsAutoEnrolled: number; followUpsScheduled: number }) {
    const { generateEnhancedBriefingEmail } = await import("../../server/jobs/autonomousDealMachine");
    return generateEnhancedBriefingEmail({
      orgId: A,
      orgName: "Org",
      recipientEmail: "owner@example.test",
      recipientName: "Owner",
      date: "Friday, December 18, 2026",
      overnightActivity: activity,
      pipeline: { activeDeals: 0, dealsClosingThisWeek: 0, hotLeads: 0, leadsGoingColdToday: 0, offersAwaitingResponse: 0, totalPipelineValue: 0 },
      topActions: [],
      marketPulse: [],
      topLeadsToContact: [],
      atlasHighlights: "",
    } as Parameters<typeof generateEnhancedBriefingEmail>[0]);
  }
  const tile = (n: number, label: string) => new RegExp(`>${n}</div><div[^>]*>${label}</div>`);

  it("prints no Leads Added or Follow-Ups Queued tile when nothing was added or queued", async () => {
    const html = await briefing({ newDealsFound: 7, hotDealsFound: 0, leadsAutoEnrolled: 0, followUpsScheduled: 0 });
    expect(html).toContain("Overnight Activity"); // non-vacuous: the block rendered
    expect(html).toMatch(tile(0, "Hot Deals Found")); // a measured zero still shows
    expect(html).toMatch(tile(7, "Matched"));
    expect(html).not.toContain("Leads Added");
    expect(html).not.toContain("Follow-Ups Queued");
    expect(html).toContain("grid-template-columns: 1fr 1fr;");
  });

  it("prints each of them, with its count, when it counted something", async () => {
    const html = await briefing({ newDealsFound: 7, hotDealsFound: 2, leadsAutoEnrolled: 4, followUpsScheduled: 3 });
    expect(html).toMatch(tile(4, "Leads Added"));
    expect(html).toMatch(tile(3, "Follow-Ups Queued"));
    expect(html).toContain("grid-template-columns: 1fr 1fr 1fr 1fr;");
    const onlyFollowUps = await briefing({ newDealsFound: 7, hotDealsFound: 2, leadsAutoEnrolled: 0, followUpsScheduled: 3 });
    expect(onlyFollowUps).toMatch(tile(3, "Follow-Ups Queued"));
    expect(onlyFollowUps).not.toContain("Leads Added");
    expect(onlyFollowUps).toContain("grid-template-columns: 1fr 1fr 1fr;");
  });
});
