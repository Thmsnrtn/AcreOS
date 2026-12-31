/**
 * Nobody is told a sales statistic that nobody measured.
 *
 * Until 2026-12-21 the morning email said "Hot leads contacted within 24 hours
 * have 3x higher close rates", the monthly letter said a deal left 14 days
 * loses 40% of its chance, and Pax answered from a list that opened with "80%
 * of land deals close after the 4th contact". No record of any of it exists.
 *
 * POPULATION: every string literal, template, `+` join and JSX sentence in
 * `server/`, `client/src/` and `shared/`, plus the served pages in
 * `content/learn/`. Literals are parsed, so a comment is never read. What is
 * left out is named below: founder-only surfaces, code whose words reach no
 * customer (each entry checked against its importers and the client's own
 * calls), and a short list of sentences that look like a claim and are not one.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { REPO_ROOT, listServerSources, rel } from "../helpers/serverPopulation";
import { outcomeStatistics, readableJsonStrings, readableLiterals, type LiteralText } from "../helpers/outcomeStatistics";
import { ATLAS_CORE_METHODOLOGY } from "../../server/ai/paxExecutivePrompt";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** Surfaces only the founder reads, or the company's own internal agents. */
const FOUNDER_ONLY: Array<{ path: RegExp; why: string }> = [
  { path: /^client\/src\/(?:pages|components)\/founder(?:\/|-)/, why: "founder pages" },
  { path: /^server\/routes-founder/, why: "founder routes" },
  { path: /^server\/services\/(?:autopilot|solene|founder)\//, why: "the founder's own operating agents" },
  { path: /^server\/services\/(?:companyAgents|agentSelfCalibrationV10|closedLoopLearningV10|confidenceCascadeV14|growthAdService)\.ts$/, why: "company agents and the platform's own ads, imported only by founder and admin code" },
  { path: /^shared\/architecture\//, why: "engineering records, rendered nowhere a customer looks" },
];

/**
 * Words written for an endpoint no screen calls. They reach nobody today, so
 * they were left as they are; the day a screen calls one of these paths, or new
 * server code imports the module, this list goes red and the words must be
 * cleaned first.
 */
const REACHES_NOBODY: Array<{ file: string; importers: string[]; clientPaths: RegExp }> = [
  { file: "server/services/marketPulseEngine.ts", importers: ["server/routes-data-intelligence.ts"], clientPaths: /data-intel\/market-pulse/ },
  { file: "server/services/leadIntelligenceEngine.ts", importers: ["server/routes-data-intelligence.ts", "server/services/leads/index.ts"], clientPaths: /data-intel\/lead-intelligence/ },
  { file: "server/routes-data-intelligence.ts", importers: ["server/routes.ts"], clientPaths: /data-intel\/lead-intelligence\/focus/ },
  { file: "server/services/prospectIntelligence.ts", importers: ["server/routes-data-intelligence.ts"], clientPaths: /data-intel\/(?:prospect|freedom-number|campaign-intel)/ },
  { file: "server/services/dataIntelligenceEngine.ts", importers: ["server/routes-data-intelligence.ts"], clientPaths: /data-intel\/(?:opportunity-score|signal-catalog|data-freshness|county-score)/ },
  { file: "server/services/parcelIntelligenceFusion.ts", importers: ["server/routes-data-intelligence.ts", "server/services/properties/index.ts"], clientPaths: /data-intel\/(?:parcel-intelligence|screen-counties)/ },
  {
    file: "server/services/dispositionOptimizer.ts",
    // pipelineIntelligence reads the strategy's name only, never its words.
    importers: ["server/routes-ai-operations.ts", "server/routes-disposition.ts", "server/services/pipelineIntelligence.ts"],
    clientPaths: /\/api\/disposition|ai(?:-ops)?\/disposition\//,
  },
  {
    file: "server/services/sellerMotivationEngine.ts",
    // dealMachineFeedstock shows the factor names, the score and the grade only.
    importers: ["server/routes-epic-services.ts", "server/services/dealMachineFeedstock.ts", "server/services/leadIntelligenceEngine.ts"],
    clientPaths: /\/api\/seller-motivation/,
  },
];

/** Sentences the predicate matches that state no outcome nobody measured. */
const ALLOWED: Array<{ file: string; says: string; why: string }> = [
  { file: "server/ai/paxExecutivePrompt.ts", says: "leave callback number twice", why: "how to leave a voicemail" },
  { file: "server/ai/vaService.ts", says: "Response rate (target: 1-3%)", why: "a target the operator sets, on a founder-only panel" },
  { file: "server/routes-campaigns.ts", says: "Winner must have >10% better response rate", why: "the rule this button applies to the customer's own counts" },
  { file: "server/services/cmo/brandProfiles.ts", says: "guaranteed returns", why: "the list of phrases an ad may not use" },
  { file: "server/services/dueDiligenceEngine.ts", says: "-15% offer adjustment applied", why: "a deduction this tool applied, stated as one" },
  { file: "server/services/legalIntelligence.ts", says: "20% premium", why: "statutory redemption premium" },
  { file: "server/services/legalIntelligence.ts", says: "significantly increases partition risk", why: "a legal risk note, not a sales result" },
  { file: "server/services/sellerIntentPredictor.ts", says: "response rate (50%+)", why: "this lead's own replies over the customer's own messages" },
  { file: "server/services/sellerIntentPredictor.ts", says: "response rate (25%+)", why: "this lead's own replies over the customer's own messages" },
  { file: "server/services/workflow-engine.ts", says: "When county data shows a new owner", why: "describes a trigger" },
  { file: "client/src/components/deal-calculator.tsx", says: "After 10% selling costs", why: "a cost assumption, stated as one" },
  { file: "client/src/pages/learn/DataSnapshotBand.tsx", says: "What the free data shows in", why: "names a public dataset" },
  { file: "client/src/pages/price-optimizer.tsx", says: "15% discount for faster close", why: "a discount the customer chooses" },
  // 2026-12-31: the badge moved out of properties.tsx into its own file; the sentence is unchanged.
  { file: "client/src/components/properties/hold-period-badge.tsx", says: "3.8% NIIT IF investor", why: "a tax rate" },
  { file: "shared/openData/corporaManifest.ts", says: "30 m historically", why: "raster resolution" },
  { file: "shared/outreach/templates.ts", says: "highest-response format", why: "direct-mail template list; no screen calls /api/direct-mail/templates (checked below)" },
  { file: "content/learn/county/", says: "data shows for", why: "names a public dataset" },
  { file: "content/learn/land-flipping/florida.json", says: "case law has historically been", why: "case law" },
  { file: "content/learn/land-flipping/texas.json", says: "25% premium in the first year", why: "statutory redemption premium" },
  { file: "content/learn/note-investing/florida.json", says: "premium changes of 20-50%", why: "insurance premiums, not a sales result" },
  { file: "content/learn/note-investing/texas.json", says: "caps interest at 18%", why: "a usury statute" },
];

function listClientish(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "__tests__") walk(p);
      } else if (/\.(?:tsx?|json)$/.test(e.name) && !/\.(?:test|spec|d)\.tsx?$/.test(e.name)) out.push(p);
    }
  };
  walk(path.join(REPO_ROOT, dir));
  return out;
}

interface Read {
  file: string;
  source: string;
  texts: LiteralText[];
  /** Each claim the file states. Worked out once, for every test below. */
  claims: Array<{ line: number; rule: string; sentence: string }>;
}

let cached: Read[] | null = null;
function population(): Read[] {
  cached ??= [...listServerSources(), ...["client/src", "shared", "content/learn"].flatMap(listClientish)].map((p) => {
    const source = fs.readFileSync(p, "utf8");
    const texts = p.endsWith(".json") ? readableJsonStrings(source) : readableLiterals(source, p);
    const claims = texts.flatMap((t) => outcomeStatistics(t.text).map((c) => ({ line: t.line, rule: c.rule, sentence: c.sentence })));
    return { file: rel(p), source, texts, claims };
  });
  return cached;
}

const excluded = (file: string) =>
  FOUNDER_ONLY.some((f) => f.path.test(file)) || REACHES_NOBODY.some((r) => r.file === file);

const allowedBy = (file: string, sentence: string) =>
  ALLOWED.filter((a) => (a.file.endsWith("/") ? file.startsWith(a.file) : a.file === file) && sentence.includes(a.says));

describe("no made-up sales statistics", () => {
  it("reads the whole population, each part of it", () => {
    const files = population();
    const count = (prefix: string) => {
      const of = files.filter((f) => f.file.startsWith(prefix));
      return { files: of.length, texts: of.reduce((n, f) => n + f.texts.length, 0) };
    };
    // Measured 2026-12-21: about 3,340 files and 57,000 texts in all.
    for (const [prefix, minFiles, minTexts] of [
      ["server/", 1000, 20000],
      ["client/src/", 700, 12000],
      ["shared/", 100, 2000],
      ["content/learn/", 10, 300],
    ] as const) {
      const c = count(prefix);
      expect(c.files, `${prefix} files`).toBeGreaterThan(minFiles);
      expect(c.texts, `${prefix} texts`).toBeGreaterThan(minTexts);
    }
    for (const must of [
      "server/ai/paxExecutivePrompt.ts",
      "server/ai/executive.ts",
      "server/jobs/autonomousDealMachine.ts",
      "server/services/customerNarrative.ts",
      "client/src/pages/blind-offer-wizard.tsx",
      "shared/lifecycle/messages.ts",
    ]) {
      // Characters, not count: the Pax prompt is one very long template.
      const chars = files.find((f) => f.file === must)?.texts.reduce((n, t) => n + t.text.length, 0) ?? 0;
      expect(chars, must).toBeGreaterThan(2000);
      expect(excluded(must), must).toBe(false);
    }
  });

  it("states no outcome statistic a customer can read or Pax can repeat", () => {
    const found = population()
      .filter((f) => !excluded(f.file))
      .flatMap((f) =>
        f.claims
          .filter((c) => allowedBy(f.file, c.sentence).length === 0)
          .map((c) => `${f.file}:${c.line} [${c.rule}] ${c.sentence.slice(0, 200)}`),
      );
    expect(
      [...new Set(found)],
      "Nobody measured this. Keep the advice and drop the number, or show the customer's own figure.",
    ).toEqual([]);
  });

  it("every allowed sentence still exists, and every excluded path still matches something", () => {
    const files = population();
    const stale = ALLOWED.filter(
      (a) => !files.some((f) => f.claims.some((c) => allowedBy(f.file, c.sentence).includes(a))),
    );
    expect(stale.map((a) => `${a.file}: ${a.says}`)).toEqual([]);
    expect(FOUNDER_ONLY.filter((f) => !files.some((x) => f.path.test(x.file))).map((f) => String(f.path))).toEqual([]);
  });

  it("the words left alone because they reach nobody still reach nobody", () => {
    const files = population();
    const clientTexts = files
      .filter((f) => f.file.startsWith("client/src/") && !FOUNDER_ONLY.some((x) => x.path.test(f.file)))
      // Paths are single words, so they are read from the source here; a mention
      // in a comment is stripped by reading quoted strings only.
      .flatMap((f) => [...f.source.matchAll(/["'`]([^"'`\n]*\/api\/[^"'`\n]*)["'`]/g)].map((m) => ({ file: f.file, url: m[1] })));
    expect(clientTexts.length, "client API paths read").toBeGreaterThan(500);
    const called = REACHES_NOBODY.flatMap((r) =>
      clientTexts.filter((c) => r.clientPaths.test(c.url)).map((c) => `${c.file} calls ${c.url}, which serves ${r.file}`),
    );
    expect(called).toEqual([]);
    expect(clientTexts.filter((c) => c.url.includes("/api/direct-mail/templates"))).toEqual([]);

    for (const r of REACHES_NOBODY) {
      const name = path.basename(r.file, ".ts");
      const importers = files
        .filter((f) => f.file.startsWith("server/") && new RegExp(String.raw`(?:from|import\()\s*["'][^"']*\/${name}["']`).test(f.source))
        .map((f) => f.file)
        .sort();
      expect(importers, `${r.file} is imported by`).toEqual([...r.importers].sort());
    }
  });

  it("a forecast built from fixed inputs says on the screen that it is an assumption", () => {
    const words = (file: string) =>
      (population().find((f) => f.file === file)?.texts ?? []).map((t) => t.text.replace(/\s+/g, " ")).join("\n");
    // getPortfolioHoldings gives every property the same growth; the screen must
    // state the same figure, so changing one without the other goes red.
    const growth = population()
      .find((f) => f.file === "server/services/portfolioOptimizer.ts")!
      .source.match(/^\s*annualAppreciation: (\d+),/m)?.[1];
    expect(growth).toBeDefined();
    const optimizer = words("client/src/pages/portfolio-optimizer.tsx");
    expect(optimizer).toMatch(/rest on assumptions, not on your market/);
    // The card itself says it, beside the figure, not only the paragraph above it.
    const page = population().find((f) => f.file === "client/src/pages/portfolio-optimizer.tsx")!.source;
    expect(page).toMatch(/label="Avg appreciation"\s+value=\{[^\n]+\}\s+sub="Assumed, not measured"/);
    expect(optimizer).toContain(`assumed to gain about ${growth}% a year`);
    expect(words("client/src/components/ai-offer-generator.tsx")).toMatch(/percentage is an assumption, not a measurement/);
  });

  // Ads are public, so the ad script generator is read like any customer surface.
  it("tells the ad script generator to state no figure it was not given", () => {
    const files = population().filter((f) => f.file.startsWith("server/services/cmo/"));
    expect(files.length).toBeGreaterThan(5);
    const prompt = files.find((f) => f.file === "server/services/cmo/scriptGenerator.ts")!.texts.map((t) => t.text).join("\n");
    expect(prompt).toMatch(/State no statistic, study, percentage, multiple or customer result unless it appears word for word/);
    expect(prompt).toMatch(/applies to stat_then_demo too/);
  });

  it("tells Pax that its figures are rules of thumb", () => {
    expect(ATLAS_CORE_METHODOLOGY).toMatch(/rules of thumb, not measurements/i);
    expect(ATLAS_CORE_METHODOLOGY).toMatch(/never quote them as statistics or as a promise of results/i);
    expect(ATLAS_CORE_METHODOLOGY).toMatch(/prefer the customer's own numbers/i);
    // The instruction has to come before the figures it governs.
    expect(ATLAS_CORE_METHODOLOGY.search(/rules of thumb, not/i)).toBeLessThan(ATLAS_CORE_METHODOLOGY.search(/\d+–\d+%/));
  });
});

describe("the predicate and the reader", () => {
  const claims = (src: string, name = "x.tsx") =>
    readableLiterals(src, name).flatMap((t) => outcomeStatistics(t.text)).length;

  it("reads every shape a sentence is written in, and never a comment", () => {
    expect(claims(`const a = "80% of land deals close after the 4th contact";`), "string").toBeGreaterThan(0);
    expect(claims("const a = `Hi ${name}, hot leads have 3x higher close rates`;"), "template").toBeGreaterThan(0);
    expect(claims(`const a = "Listings with terms convert " + "3-5x better than cash";`), "join").toBeGreaterThan(0);
    expect(claims(`const a = ["ok then", ok ? "a second letter doubles response odds" : "no news"];`), "ternary").toBeGreaterThan(0);
    expect(claims("const a = `x ${ok ? \"a second letter doubles response odds\" : \"\"} y`;"), "hole").toBeGreaterThan(0);
    expect(claims(`const a = <p>Four out of <b>five sellers</b> answer</p>;`), "split JSX").toBeGreaterThan(0);
    expect(claims(`const a = <T title="Drone photos dramatically increase inquiries" />;`), "attribute").toBeGreaterThan(0);
    expect(claims(`// "80% of land deals close after the 4th contact"\n/* 3x higher close rates */ const a = "hello there";`), "comment").toBe(0);
    expect(claims(`logger.info("80% of land deals close late");`), "log line").toBe(0);
    expect(claims("const a = `Your response rate is ${rate}%`;"), "the customer's own figure").toBe(0);
  });

  it.each([
    "Most of the money is in follow-up: eight in ten deals close after the fourth letter",
    "Reach a hot lead the same day and you are three times more likely to close",
    "Sellers who get a second letter are twice as likely to reply",
    "Close probability falls by 40 percent after two weeks",
    "Owner-financed listings sell 4 times faster",
    "Winter mailings lift response rates by 25%",
    "Response rates: 1–5% on direct mail is excellent",
    "This format has the highest response rate",
    "Weekly mail is the number one predictor of deal flow",
    "84 payments of pure passive income",
    "Discipline prevents 90% of problems",
  ])("catches: %s", (s) => {
    expect(outcomeStatistics(s)).not.toEqual([]);
  });

  it.each([
    "Offer at 10–30% of retail market value, a common starting point",
    "Seller finance terms: 9–12% interest, 60–84 month term, 5–20% down payment",
    "Common portfolio targets: default rate < 5%, average note age < 30 months",
    "Call your hottest leads first, while they are expecting to hear from you",
    "Redemption period is 2 years at 18% interest",
    "Your property tax is 1.2% of assessed value",
  ])("leaves alone: %s", (s) => {
    expect(outcomeStatistics(s)).toEqual([]);
  });
});
