/**
 * Hardship never lowers the number, and nobody is coached to press a seller.
 *
 * Founder decision, 2026-12-23: "The offer comes from the land's value, its
 * condition, the costs and the customer's target profit. Hardship never lowers
 * the number. The pressure tactics go."
 *
 * Five places used to price the seller: the negotiation helper, the motivation
 * score, the seller-intent range, the blind-offer tier and the price suggestion.
 * Here the first, second and fourth are asked about the SAME land under owners who
 * could not be more different, and must answer with the same money. The two that
 * read their facts from the database are in the `.realdb` sibling.
 *
 * The last block reads every string the server, shared code and pages carry
 * (parsed, so a comment recording a removed phrase isn't one).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/usdaNassService", () => ({ getCachedCountySnapshot: async () => null, getCachedLandTrend: async () => null }));

import { computeSellerMotivationScore, type SellerMotivationInput } from "../../server/services/sellerMotivationEngine";
import { calculateBlindOffer, isBlindOfferRefusal } from "../../server/services/blindOfferCalculator";
import { selectNegotiationStrategy, type MotivationProfile } from "../../server/services/sellerPsychologyStrategy";
import { getOutreachRecommendation } from "../../server/services/prospectIntelligence";
import { PAX_EXECUTIVE_SYSTEM_PROMPT } from "../../server/ai/paxExecutivePrompt";
import { ATLAS_CORE_METHODOLOGY } from "../../server/ai/paxExecutivePrompt";

const ROOT = path.resolve(__dirname, "../..");

/** Everything the score reads as trouble, switched on at once. */
const STRUGGLING: SellerMotivationInput = {
  isTaxDelinquent: true, taxDelinquentYears: 6, taxDelinquentAmount: 9_000, isUpForTaxSale: true,
  hasLiens: true, hasJudgments: true, isInherited: true, isEstate: true, inProbate: true,
  isOutOfState: true, ownerState: "OH", priceReductions: 3, daysOnMarket: 400,
};

describe("the same land gets the same offer", () => {
  it("from the motivation score, whoever owns it", () => {
    const land = { estimatedCurrentValue: 60_000, assessedValue: 48_000 };
    const calm = computeSellerMotivationScore(land);
    const struggling = computeSellerMotivationScore({ ...land, ...STRUGGLING });
    // The two owners really are far apart, or equality below proves nothing.
    expect(struggling.score - calm.score).toBeGreaterThan(40);
    expect(calm.suggestedOffer?.amount).toBeGreaterThan(0);
    expect(struggling.suggestedOffer).toEqual(calm.suggestedOffer);
    expect(struggling.suggestedFinanceTerms).toEqual(calm.suggestedFinanceTerms);
    expect(struggling.advice).toContain("Be patient");
    expect(calm.advice).toBeUndefined();
  });

  it("and the customer's target profit does move it", () => {
    const offer = (pct?: number) => computeSellerMotivationScore({ estimatedCurrentValue: 60_000 }, pct === undefined ? null : { targetProfitPct: pct }).suggestedOffer!.amount;
    expect(offer(40)).toBeLessThan(offer());
    expect(offer(10)).toBeGreaterThan(offer());
  });

  it("from the blind-offer calculator, even when an old page still sends the owner's troubles", async () => {
    const saleDate = new Date().toISOString().slice(0, 10);
    const comps = [1_000, 1_050, 1_100, 1_200, 1_300].map((pricePerAcre) => ({ pricePerAcre, acres: 10, totalPrice: pricePerAcre * 10, source: "county_records" as const, saleDate }));
    const ask = async (extra: object) => {
      const r = await calculateBlindOffer({ state: "AZ", county: "Mohave", targetAcres: 10, comps, ...extra });
      if (isBlindOfferRefusal(r)) throw new Error("refused");
      return r;
    };
    const plain = await ask({});
    const struggling = await ask({ sellerProfile: { isTaxDelinquent: true, taxDelinquentYears: 6, isOutOfState: true, isInherited: true } });
    expect(struggling.recommendedTier).toEqual(plain.recommendedTier);
    expect(JSON.stringify(struggling)).toBe(JSON.stringify(plain).replace(/"generatedAt":"[^"]*"/, () => JSON.stringify(struggling).match(/"generatedAt":"[^"]*"/)?.[0] ?? ""));
  });
});

describe("a seller in a hard spot gets patience", () => {
  const profile = (over: Partial<MotivationProfile>): MotivationProfile => ({
    leadId: 1, intentScore: 85, intentLevel: "very_high", primaryMotivation: null, lifeEvent: null,
    urgencyLevel: "high", priceFlexibility: "high", emotionalAttachment: "low", ...over,
  });

  it.each(["financial_distress", "inheritance", "divorce"])("%s", (lifeEvent) => {
    const s = selectNegotiationStrategy(profile({ lifeEvent }));
    expect(s.primaryStrategy).toBe("patience");
    expect(s.reasoning).toContain("give them time to get advice from a lawyer or someone they trust");
    expect(s.reasoning).toContain("Their situation doesn't change your offer.");
  });

  it("a tax auction next week is a reason to be clear, not quick", () => {
    const r = getOutreachRecommendation(0, "HOT", 7);
    expect(r.message).toContain("paying the taxes and keeping the land");
    expect(`${r.nextAction} ${r.message} ${r.reason}`).not.toMatch(/urgent|today|peak|losing/i);
  });
});

describe("the prompts", () => {
  it("Pax is told that trouble never lowers an offer, and never to coach pressure", () => {
    const prompt = `${ATLAS_CORE_METHODOLOGY}\n${PAX_EXECUTIVE_SYSTEM_PROMPT}`;
    expect(prompt).toContain("NEVER suggest a lower one because a seller is behind on taxes, grieving, divorcing, short of money or in a hurry");
    expect(prompt).toContain("NEVER coach pressure");
    expect(prompt).toContain("be patient and give them time to get advice");
  });
});

/** Coaching that presses a seller, or prices one. Each was live on 2026-12-22. */
const PRESSURE: ReadonlyArray<[RegExp, string]> = [
  [/risks? of waiting/i, "Highlight risks of waiting (tax implications, maintenance costs)"],
  [/appeal to (their )?emotions?/i, "Appeal to emotions and legacy"],
  [/psychologically surrendered/i, "seller who has psychologically surrendered the property"],
  [/maximum leverage/i, "6-18 months before tax auction for maximum leverage"],
  [/peak motivation/i, "This is the peak motivation window."],
  [/time[- ]limited offer/i, "letter #3 with a time-limited offer variation"],
  [/(add|convey|create)s? (a sense of )?urgency/i, "Convey a sense of urgency and motivation"],
  [/more time pressure/i, "offer at 15% of FMV, sellers have more time pressure"],
  [/favor acting now/i, "Highlight conditions that favor acting now"],
  [/ultra-motivated/i, "Ultra-motivated sellers"],
  [/isn't a lowball/i, "The 25-cent offer isn't a lowball"],
  [/offer fast/i, "Look up the owner and make an offer fast"],
  [/golden combination/i, "Out-of-state + delinquent = golden combination"],
];
/** Sentences that forbid the phrase, or press nobody who is selling land. */
const ALLOWED: ReadonlyArray<[string, RegExp]> = [
  ["server/services/fairLandOffer.ts", /Never warn about the risks of waiting/],
  ["server/services/dispositionOptimizer.ts", /Creates urgency among buyers/],
];

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|__tests__/.test(e.name)) sources(p, out); }
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}
function strings(file: string, text: string): string[] {
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isJsxText(n) || n.kind === ts.SyntaxKind.TemplateHead || n.kind === ts.SyntaxKind.TemplateMiddle || n.kind === ts.SyntaxKind.TemplateTail) found.push((n as ts.LiteralLikeNode).text);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return found;
}

describe("the pressure stays gone", () => {
  it("every pattern still catches the line it was written for", () => {
    for (const [pattern, was] of PRESSURE) expect(was, String(pattern)).toMatch(pattern);
    expect(strings("a.ts", "// peak motivation\nconst a = `hi ${1} peak motivation`;").filter((s) => /peak motivation/.test(s))).toHaveLength(1);
  });

  it("no string in the product says any of it", () => {
    const files = ["server", "shared", "client/src"].flatMap((d) => sources(path.join(ROOT, d)));
    expect(files.length).toBeGreaterThan(2_500);
    const found: string[] = [];
    const used = new Set<string>();
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (!PRESSURE.some(([p]) => p.test(text))) continue; // parse only what could match
      const rel = path.relative(ROOT, file).split(path.sep).join("/");
      for (const s of strings(file, text)) {
        for (const [p] of PRESSURE) {
          const m = p.exec(s);
          if (!m) continue;
          const line = s.slice(Math.max(0, m.index - 60), m.index + 60).replace(/\s+/g, " ");
          const ok = ALLOWED.find(([f, why]) => f === rel && why.test(s));
          if (ok) used.add(ok[0]); else found.push(`${rel}: ${line}`);
        }
      }
    }
    expect(found).toEqual([]);
    expect([...used].sort(), "an allowed line is gone; delete its entry").toEqual(ALLOWED.map(([f]) => f).sort());
  });
});
