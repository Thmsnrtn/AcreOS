/**
 * Claims-pass copy cures, batch A (2026-12-08) — /learn rewrites, the
 * audit-learn-pages product-claim extension, and the changelog history
 * corrections. Founder ruling (Tom, direct, 2026-12-08): public copy
 * claims only what's proven. Findings: PR #1234 "Founder calls surfaced"
 * items 1–2; evidence in docs/evidence/2026-12-08/claims-pass-land_flipper.md
 * (L-13…L-19) and claims-pass-note_investor.md (N-13, N-14).
 *
 * Three pins:
 *   1. The audit extension is LIVE: every PRODUCT_CLAIM_RULES pattern still
 *      matches the pre-cure text it was written against (a pattern that
 *      silently stops matching reads exactly like a clean corpus), and the
 *      cured corpus produces zero product-claim failures.
 *   2. The /learn cures hold on the served content itself: the false
 *      sentences are gone and the true anchors are present (vacuity).
 *   3. The four changelog corrections hold on BOTH changelog surfaces (the
 *      TS source and the served JSON): the original false sentences are
 *      gone, the visible correction marker is present, and the true
 *      remainder of each entry survives.
 *
 * If a capability is later built, change the pin in the same change as the
 * capability — the pin is what stops the copy running ahead of the code.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import {
  PRODUCT_CLAIM_RULES,
  productClaimFailures,
  loadAllContent,
  proseOf,
} from "../../scripts/audit-learn-pages";
import { CUSTOMER_CHANGELOG } from "../../client/src/data/customer-changelog";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const learnJson = (rel: string) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, "content/learn", rel), "utf8")) as {
    valueProp: string;
    faq?: { q: string; a: string }[];
  };

/** The pre-cure sentences, verbatim, each with the rule that must flag it. */
const PRE_CURE_FIXTURES: { ruleId: string; text: string }[] = [
  {
    ruleId: "lcs-recomputed-nightly",
    text: "every parcel gets a Land Credit Score recomputed nightly",
  },
  {
    ruleId: "lcs-recomputed-nightly",
    text: "a nightly-recomputed Land Credit Score on every parcel",
  },
  {
    ruleId: "statewide-layer-live",
    text: "Eighty Chains runs a live-verified statewide parcel layer — every county queryable without waiting on per-county endpoint hunting.",
  },
  {
    ruleId: "nm-all-33-counties",
    text: "Eighty Chains pre-loads the New Mexico county assessor data for all 33 counties",
  },
  {
    ruleId: "blm-master-title-lookup",
    text: "surfaces the BLM master-title plat lookup as a parcel-detail check",
  },
  {
    ruleId: "pax-ose-water-rights-watch",
    text: "Pax watches the OSE water-rights flag on each parcel record and prompts the seller-disclosure note",
  },
  {
    ruleId: "tx-transfer-tax",
    text: "the closing-cost estimator carries Texas transfer-tax defaults with Harris and Travis county overrides",
  },
  {
    ruleId: "tx-contract-for-deed-generated",
    text: "Texas contract-for-deed documents are generated per state configuration and dispatch-blocked until the statutory disclosure language is verified present.",
  },
  {
    ruleId: "usury-before-creation",
    text: "usury checked against the 50-state table before a note can be created",
  },
  {
    ruleId: "usury-before-creation",
    text: "rate checked against the usury table before a note exists",
  },
  {
    ruleId: "seller-finance-deals-usury-unscoped",
    text: "Seller-finance deals are usury-checked at creation, and the note-servicing stack takes over after the flip.",
  },
  {
    ruleId: "seller-finance-deals-usury-unscoped",
    text: "Seller-finance deals are usury-checked before they save, and the servicing stack afterward is the same.",
  },
  {
    ruleId: "atr-blocks-creation",
    text: "note creation is hard-blocked when the rate breaches the state usury table and when no ability-to-repay determination is on file",
  },
];

describe("audit-learn-pages Pass 3 — product claims without a § token", () => {
  it("registry is populated (vacuity)", () => {
    expect(PRODUCT_CLAIM_RULES.length).toBeGreaterThanOrEqual(9);
  });

  it("every rule still flags the pre-cure text it was written against", () => {
    for (const f of PRE_CURE_FIXTURES) {
      const ids = productClaimFailures(f.text).map((r) => r.id);
      expect(ids, `fixture for ${f.ruleId}`).toContain(f.ruleId);
    }
    // every rule is exercised by at least one fixture
    const exercised = new Set(PRE_CURE_FIXTURES.map((f) => f.ruleId));
    for (const r of PRODUCT_CLAIM_RULES) expect(exercised).toContain(r.id);
  });

  it("the cured corpus produces zero product-claim failures", () => {
    const pages = loadAllContent();
    expect(pages.length).toBeGreaterThanOrEqual(13); // vacuity: the walk found the corpus
    const failures: string[] = [];
    for (const p of pages) {
      const pageId = p.vertical ? `${p.vertical}/${p.stateSlug}` : `county/${p.stateSlug}`;
      for (const r of productClaimFailures(proseOf(p))) failures.push(`${pageId}: ${r.id}`);
    }
    expect(failures).toEqual([]);
  });
});

describe("/learn cures hold on the served content", () => {
  it("New Mexico: eight seeded counties, no BLM lookup, no Pax OSE watch, no per-county fee schedules", () => {
    const vp = learnJson("land-flipping/new-mexico.json").valueProp;
    expect(vp).toContain("eight county assessor endpoints"); // vacuity: the cure is present
    expect(vp).not.toMatch(/for all 33 counties/i);
    expect(vp).not.toMatch(/master-title plat lookup/i);
    expect(vp).not.toMatch(/Pax watches/i);
    expect(vp).not.toMatch(/per-county schedules are baked/i);
    expect(vp).toContain("state default");
  });

  it("Texas land: recording fees (no transfer tax), CFD generation refused, LCS on the 30-day staleness cycle", () => {
    const page = learnJson("land-flipping/texas.json");
    expect(page.valueProp).toContain("recording-fee schedules");
    expect(page.valueProp).not.toMatch(/transfer-tax defaults/i);
    expect(page.valueProp).toContain("generation is refused");
    expect(page.valueProp).not.toMatch(/generated per state configuration/i);
    expect(page.valueProp).not.toMatch(/recomputed nightly/i);
    const flow = page.faq?.find((f) => /find rural land deal flow/i.test(f.q));
    expect(flow).toBeDefined();
    expect(flow!.a).not.toMatch(/pulls these into a single normalized parcel record/i);
    expect(flow!.a).toContain("not ingested");
  });

  it("Arizona: Cochise only (Navajo is not seeded), LCS on the staleness cycle", () => {
    const vp = learnJson("land-flipping/arizona.json").valueProp;
    expect(vp).toContain("Cochise");
    expect(vp).not.toMatch(/Navajo/);
    expect(vp).not.toMatch(/nightly/i);
  });

  it("Arkansas / Florida land: no live statewide layer claim; Florida stamps are deed-only with the override on the rate", () => {
    const ar = learnJson("land-flipping/arkansas.json").valueProp;
    expect(ar).not.toMatch(/live-verified/i);
    expect(ar).not.toMatch(/every county queryable/i);
    expect(ar).toContain("gated");
    const fl = learnJson("land-flipping/florida.json").valueProp;
    expect(fl).not.toMatch(/live-verified/i);
    expect(fl).not.toMatch(/every county queryable/i);
    expect(fl).not.toMatch(/doc stamps on deeds and notes/i);
    expect(fl).toContain("Miami-Dade override applied to the stamp rate");
    expect(fl).not.toMatch(/recomputed nightly/i);
  });

  it("note pages: the usury check is scoped to notes created against a property", () => {
    const ca = learnJson("note-investing/california.json").valueProp;
    expect(ca).not.toMatch(/before a note can be created/i);
    expect(ca).toContain("usury-checked against that property's state table");
    const ga = learnJson("note-investing/georgia.json").valueProp;
    expect(ga).not.toMatch(/before a note exists/i);
    expect(ga).toContain("created against a property");
    const fl = learnJson("note-investing/florida.json").valueProp;
    expect(fl).not.toMatch(/usury screening at note creation/i);
    expect(fl).toContain("created against a property");
    const oh = learnJson("note-investing/ohio.json").valueProp;
    expect(oh).not.toMatch(/usury screening at creation/i);
    expect(oh).toContain("created against a property");
  });

  it("land pages (L-18): the usury check is the note's, including a note carried from a closed deal", () => {
    for (const rel of [
      "land-flipping/arizona.json",
      "land-flipping/arkansas.json",
      "land-flipping/texas.json",
      "land-flipping/florida.json",
    ]) {
      const vp = learnJson(rel).valueProp;
      expect(vp, rel).not.toMatch(/seller-finance deals are usury-checked/i);
      expect(vp, rel).not.toMatch(/usury-checked before they save/i);
      expect(vp, rel).toContain("carried from a closed deal");
      expect(vp, rel).toContain("usury-checked against that property's state table");
    }
  });

  it("Texas notes: ATR gates activation (the note lands as pending), CFD refused at generation", () => {
    const vp = learnJson("note-investing/texas.json").valueProp;
    expect(vp).not.toMatch(/hard-blocked when the rate breaches the state usury table and when/i);
    expect(vp).toContain("lands as pending");
    expect(vp).toContain("cannot activate until an ability-to-repay determination is on file");
    expect(vp).not.toMatch(/dispatch-blocked until the statutory disclosure language is verified/i);
    expect(vp).toContain("refused at generation");
  });
});

describe("changelog history corrections hold on both surfaces", () => {
  const served = JSON.parse(
    fs.readFileSync(path.join(ROOT, "client/public/customer-changelog.json"), "utf8"),
  ) as typeof CUSTOMER_CHANGELOG;

  const findBoth = (title: string) => {
    const fromTs = CUSTOMER_CHANGELOG.flatMap((e) => e.changes).find((c) => c.title === title);
    const fromServed = served.flatMap((e) => e.changes).find((c) => c.title === title);
    expect(fromTs, `TS entry "${title}"`).toBeDefined();
    expect(fromServed, `served entry "${title}"`).toBeDefined();
    expect(fromServed!.body).toBe(fromTs!.body); // the two surfaces never drift
    return fromTs!;
  };

  it("buy-box: versioning stays, the measured-against claim is withdrawn", () => {
    const c = findBoth("Wholesale buy-box, versioned");
    expect(c.body).toContain("saved as a new version every time you change it"); // true remainder
    expect(c.body).not.toMatch(/so you can see what criteria a deal was measured against/i);
    expect(c.body).toContain("(Correction, 2026-12-08:");
  });

  it("quiet-title: surfaced on the property's tax-history panel, not on deals", () => {
    const c = findBoth("Tax-sale redemption clock and quiet-title gate");
    expect(c.body).toContain("redemption clock shows time remaining"); // substantiated half stays
    expect(c.body).toContain("property's tax-history panel");
    expect(c.body).not.toMatch(/surfaced on tax-delinquent deals so it isn't skipped/i);
    expect(c.body).toContain("(Correction, 2026-12-08:");
  });

  it("statewide lookups: the free-cadastral announcement is withdrawn", () => {
    const c = findBoth("Free statewide parcel lookups");
    expect(c.body).not.toMatch(/can now use free statewide cadastral sources/i);
    expect(c.body).toContain("county-seeded coverage");
    expect(c.body).toContain("(Correction, 2026-12-08:");
  });

  it("Acquisition Radar: the continuous-scan announcement is withdrawn", () => {
    const c = findBoth("Acquisition Radar");
    expect(c.body).not.toMatch(/continuous scan across your active counties/i);
    expect(c.body).toContain("never wired in");
    expect(c.body).toContain("(Correction, 2026-12-08:");
  });
});
