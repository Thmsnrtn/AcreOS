#!/usr/bin/env tsx
/**
 * Audit /learn/<vertical>/<state> public claims — citation coverage and
 * product-claim honesty.
 *
 * REWORKED 2026-09-01. The original version was a gate that COULD NOT FAIL:
 * it token-matched every extracted claim against a "source" built from the
 * page's own body text, so every sentence verified against itself. A planted
 * "RangeMeridian guarantees a 900% return in 3 days under Tex. Fake Code §99.999"
 * passed 536/536. Worse, under that green light nine of ten pages' valueProps
 * advertised statute-specific product features with NO implementation (a
 * "§5.077 annual-statement generator", a "§2923.55 pre-foreclosure notice
 * workflow", …) — public capability fabrication certified by a circular
 * audit. The token-match pass is deleted, not repaired: matching prose
 * against a bare citation string was never verification.
 *
 * What replaces it — two properties a script can actually prove:
 *
 *   1. CITATION DECLARATION — every §/Chapter reference in the page's prose
 *      must be covered by the page's declared sources (exact token, or
 *      inside a declared §§X–Y range). A page cannot cite a statute it does
 *      not declare; the planted Fake Code §99.999 fails here.
 *   2. PRODUCT-CLAIM REGISTRY CHECK — a §-reference inside `valueProp` is a
 *      claim that ACREOS IMPLEMENTS something for that statute, so it must
 *      appear in shared/governance/statuteRegister.ts (the honest inventory
 *      of every statute the code takes on). Statute-specific product
 *      features the register does not carry fail here — the exact
 *      fabrication class found on 2026-09-01.
 *   3. PRODUCT-CLAIM SHAPE CHECK (added 2026-12-08) — passes 1–2 only see
 *      claims that cite a statute. The 2026-12-08 claims pass found the
 *      second class: capability claims in plain prose with no § token at
 *      all ("Land Credit Score recomputed nightly", "live-verified
 *      statewide parcel layer — every county queryable", "pre-loads …
 *      for all 33 counties", "usury checked … before a note can be
 *      created"). PRODUCT_CLAIM_RULES names each such claim shape and the
 *      code fact that refutes it; a match anywhere in a page's prose
 *      fails the page. The founder ruling behind the pass: public copy
 *      claims only what's proven.
 *
 * What this still does NOT prove: that the LEGAL prose is a correct reading
 * of the cited statutes. That is attorney review, same as everywhere else
 * in this repo. This gate keeps the pages honest about their OWN sourcing
 * and about the product; it does not practice law.
 *
 * Exit code: 0 = clean; 1 = any failure. Runs in CI (truth-engine:audit-learn).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, "..");
const LEARN_ROOT = join(REPO_ROOT, "content", "learn");

interface LearnFaqItem { q: string; a: string; }
interface LearnExample { headline: string; body: string; }
interface LearnSource { name: string; citation: string; url?: string; }
interface LearnContent {
  vertical: string;
  stateSlug: string;
  stateName: string;
  headline: string;
  metaDescription: string;
  intro: string;
  mechanics: string;
  statutes: LearnExample[];
  gotchas: LearnExample[];
  valueProp: string;
  faq: LearnFaqItem[];
  sources: LearnSource[];
}

/**
 * Section tokens the scan may skip, keyed "vertical/state:token", each with
 * a dated reason. Checked for liveness — a resolved exemption must go.
 */
const EXEMPT: Record<string, string> = {
  // (none today)
};

/**
 * All prose fields that can carry citations. County pages share only a
 * subset of the vertical-page schema (no statutes/gotchas/valueProp), so
 * every field is optional here — the audit covers whatever prose exists.
 */
export interface ProductClaimRule {
  id: string;
  pattern: RegExp;
  /** The claim shape, in the words a page would use. */
  claim: string;
  /** The code fact that refutes it, with its anchor. */
  truth: string;
}

/**
 * Claim shapes the 2026-12-08 claims pass proved false, each refuted by a
 * named code fact. A rule is retired only in the change that builds the
 * capability it guards — never to make a page pass. Liveness (every
 * pattern still matches the pre-cure text it was written against) is
 * pinned by tests/unit/learnProductClaimsAudit.test.ts: a pattern that
 * silently stops matching reads exactly like a clean corpus here.
 */
export const PRODUCT_CLAIM_RULES: ProductClaimRule[] = [
  {
    id: "lcs-recomputed-nightly",
    pattern: /Land Credit Score[^.!?]*\bnightly\b|\bnightly\b[^.!?]*Land Credit Score/i,
    claim: "Land Credit Score recomputed nightly (on every parcel)",
    truth:
      "the daily job rescores only active properties whose score is more than 30 days old " +
      "(server/jobs/landCreditScoreRecalculation.ts, STALE_DAYS = 30). No nightly full recompute exists.",
  },
  {
    id: "statewide-layer-live",
    pattern: /live-verified statewide|every county queryable/i,
    claim: "a live-verified statewide parcel layer, every county queryable",
    truth:
      "every statewide cadastral row is gated for lookup until its licence terms clear " +
      "(server/services/openData/statewideSourceRegistry.ts — \"today every state is gated\"). " +
      "Coverage is seeded county by county.",
  },
  {
    id: "nm-all-33-counties",
    pattern: /for all 33 counties/i,
    claim: "New Mexico county assessor data pre-loaded for all 33 counties",
    truth:
      "eight New Mexico county assessor endpoints are seeded (server/services/parcel.ts), not 33.",
  },
  {
    id: "blm-master-title-lookup",
    pattern: /master-title plat lookup/i,
    claim: "the BLM master-title plat lookup surfaced as a parcel-detail check",
    truth:
      "no BLM master-title lookup exists in the product. Checking a parcel against the plat " +
      "is the operator's own diligence (the pages may advise it; they may not claim RangeMeridian surfaces it).",
  },
  {
    id: "pax-ose-water-rights-watch",
    pattern: /Pax watches[^.!?]*water-rights/i,
    claim: "Pax watches the OSE water-rights flag on each parcel",
    truth:
      "Pax does not watch OSE water-rights status; the only OSE reference in the product is a " +
      "link (shared/landData/parcelTruths.ts).",
  },
  {
    id: "tx-transfer-tax",
    pattern: /transfer-tax defaults/i,
    claim: "Texas transfer-tax defaults in the closing-cost estimator",
    truth:
      "Texas has no transfer tax (shared/regulatory/transferTax.ts: TX is none — Tex. Const. art. VIII " +
      "§ 29 bars one). The Harris/Travis entries are recording-fee schedules " +
      "(server/services/countyRecordingFees.ts).",
  },
  {
    id: "tx-contract-for-deed-generated",
    pattern: /generated per state configuration|contract-for-deed documents are generated/i,
    claim: "Texas contract-for-deed documents are generated per state configuration",
    truth:
      "generation is refused: the template carries no statutory disclosure text and RangeMeridian does not " +
      "author it (server/services/documents.ts, generateLandContract throws DisclosureRequiredError).",
  },
  {
    id: "usury-before-creation",
    pattern: /before a note can be created|before a note exists/i,
    claim: "usury checked before a note can be created / before a note exists",
    truth:
      "the usury hard block runs at creation only when the create carries a property in a known " +
      "state (server/routes-finance.ts); the CSV import and property-less creation bypass it. " +
      "The check is real but scoped — it is not a precondition of every note.",
  },
  {
    id: "seller-finance-deals-usury-unscoped",
    pattern: /seller-finance deals are usury-checked|usury-checked before they save/i,
    claim: "seller-finance deals are usury-checked at creation / before they save",
    truth:
      "the usury hard block is on the NOTE: POST /api/notes (server/routes-finance.ts) and the " +
      "deal → note carry (server/routes-notes.ts, carryUsuryRefusal), each for a note against a " +
      "property in a state with a usury table. The deal create/update check reads only the deal " +
      "calculator's rate, so a deal is not usury-checked as such (L-18, 2026-12-16).",
  },
  {
    id: "atr-blocks-creation",
    pattern: /hard-blocked[^.!?]*when no ability-to-repay/i,
    claim: "note creation is hard-blocked when no ability-to-repay determination is on file",
    truth:
      "creation lands the note as pending; the ability-to-repay determination gates activation, " +
      "not creation (server/routes-finance.ts, the §1026.43 activation gate).",
  },
];

/** Rules whose claim shape appears in `text`. */
export function productClaimFailures(text: string): ProductClaimRule[] {
  return PRODUCT_CLAIM_RULES.filter((r) => r.pattern.test(text));
}

export function proseOf(c: LearnContent): string {
  return [
    c.headline, c.metaDescription, c.intro, c.mechanics, c.valueProp,
    ...(c.statutes ?? []).map((s) => `${s.headline} ${s.body}`),
    ...(c.gotchas ?? []).map((g) => `${g.headline} ${g.body}`),
    ...(c.faq ?? []).map((f) => `${f.q} ${f.a}`),
  ].filter(Boolean).join("\n");
}

/** §-and-Chapter tokens in a text: "5.077", "51.002", "392", "44-14-162"… */
function citationTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/§§?\s*([\d][\w.\-]*)/g)) out.push(m[1]);
  for (const m of text.matchAll(/Chapters?\s+(\d[\w.]*(?:\s*(?:,|and)\s*\d[\w.]*)*)/gi)) {
    for (const t of m[1].split(/\s*(?:,|and)\s*/)) out.push(t);
  }
  return out.map((t) => t.replace(/[).,;:]+$/, "")).filter(Boolean);
}

/** Numeric ranges declared as §§X-Y (or §§X–Y / "X through Y"). */
function declaredRanges(citation: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const m of citation.matchAll(/§§?\s*([\d.]+)\s*[-–]\s*(?:§§?\s*)?([\d.]+)/g)) {
    const a = parseFloat(m[1]);
    const b = parseFloat(m[2]);
    if (Number.isFinite(a) && Number.isFinite(b)) ranges.push([Math.min(a, b), Math.max(a, b)]);
  }
  return ranges;
}

function covered(token: string, sources: LearnSource[]): boolean {
  const joined = sources.map((s) => `${s.name} ${s.citation}`).join("\n");
  if (joined.includes(token)) return true;
  const n = parseFloat(token);
  if (Number.isFinite(n) && sources.some((s) => declaredRanges(s.citation).some(([a, b]) => n >= a && n <= b))) {
    return true;
  }
  // A declared chapter covers its own subsections: §392 covers §392.301,
  // Chapter 180 covers §180.003. Only the pre-dot prefix qualifies — a
  // declared §5.061 never covers §5.077.
  const dot = token.indexOf(".");
  if (dot > 0) {
    const chapter = token.slice(0, dot);
    return new RegExp(`(?:§§?\\s*|Chapters?[^.]*?)${chapter}(?![\\d.])`).test(joined);
  }
  return false;
}

export function loadAllContent(): LearnContent[] {
  // RECURSIVE, deliberately: the original loader read only *.json directly
  // under each vertical, so the county pages (county/arizona/*.json,
  // county/texas/*.json) were never in the audit population at all —
  // 13 public pages existed, 10 were audited (found 2026-09-01, the same
  // day as the circular-source defect). A new nesting level must never
  // silently shrink the population again.
  const out: LearnContent[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (e.name.endsWith(".json")) {
        out.push(JSON.parse(readFileSync(full, "utf8")) as LearnContent);
      }
    }
  };
  walk(LEARN_ROOT);
  return out;
}

function main() {
  console.log("[truth-engine] auditing /learn pages (citation coverage + product-claim honesty)…");
  console.log("");
  const registerText = readFileSync(
    join(REPO_ROOT, "shared/governance/statuteRegister.ts"),
    "utf8",
  );
  const pages = loadAllContent();
  let failures = 0;
  let tokensSeen = 0;
  let vpTokensSeen = 0;
  let productClaimScans = 0;

  for (const c of pages) {
    const pageId = c.vertical ? `${c.vertical}/${c.stateSlug}` : `county/${c.stateSlug}/${(c as any).countySlug}`;
    const pageFailures: string[] = [];

    // Pass 1 — every cited section is declared as a source.
    for (const token of new Set(citationTokens(proseOf(c)))) {
      tokensSeen += 1;
      if (EXEMPT[`${pageId}:${token}`]) continue;
      if (!covered(token, c.sources)) {
        pageFailures.push(`cites §${token} but declares no source covering it`);
      }
    }

    // Pass 2 — valueProp §-references are product claims; each must be a
    // statute the register carries (i.e. an implementation that exists).
    for (const token of new Set(citationTokens(c.valueProp ?? ""))) {
      vpTokensSeen += 1;
      if (EXEMPT[`${pageId}:valueProp:${token}`]) continue;
      if (!registerText.includes(token)) {
        pageFailures.push(
          `valueProp claims a product capability for §${token}, which the statute register does not carry — ` +
            `either the feature does not exist (rewrite the claim) or the register is missing a REAL implementation (add the entry with its code sites)`,
        );
      }
    }

    // Pass 3 — product claims with no § token (PRODUCT_CLAIM_RULES). Scans
    // the whole prose, not just valueProp: a claim shape can sit in any
    // field a visitor reads, so the check follows the prose, not the field.
    productClaimScans += PRODUCT_CLAIM_RULES.length;
    for (const rule of productClaimFailures(proseOf(c))) {
      pageFailures.push(
        `product claim "${rule.claim}" — ${rule.truth} ` +
          `Rewrite the claim to what the code does; if the capability has since been built, ` +
          `retire rule "${rule.id}" in the same change.`,
      );
    }

    // Structure.
    if (c.sources.length < 2) pageFailures.push(`only ${c.sources.length} declared source(s)`);

    const mark = pageFailures.length === 0 ? "OK" : "FAIL";
    console.log(`[${mark}] /learn/${pageId}`);
    for (const f of pageFailures) console.log(`       ${f}`);
    failures += pageFailures.length;
  }

  // Vacuity floors — a parser matching nothing reads exactly like a clean corpus.
  if (pages.length < 8) { failures += 1; console.error("[VACUOUS] fewer than 8 learn pages loaded"); }
  if (tokensSeen < 50) { failures += 1; console.error(`[VACUOUS] citation parser saw only ${tokensSeen} tokens`); }
  if (PRODUCT_CLAIM_RULES.length < 9) { failures += 1; console.error(`[VACUOUS] product-claim registry shrank to ${PRODUCT_CLAIM_RULES.length} rules`); }
  if (productClaimScans < pages.length * PRODUCT_CLAIM_RULES.length) { failures += 1; console.error("[VACUOUS] product-claim scan did not cover every page"); }
  for (const key of Object.keys(EXEMPT)) {
    const [pageId] = key.split(":");
    const page = pages.find((c) =>
      (c.vertical ? `${c.vertical}/${c.stateSlug}` : `county/${c.stateSlug}/${(c as any).countySlug}`) === pageId);
    const token = key.split(":").pop() as string;
    if (!page || !proseOf(page).includes(token)) {
      failures += 1;
      console.error(`[STALE-EXEMPT] ${key} no longer occurs — remove the exemption.`);
    }
  }

  console.log("");
  console.log(
    `[truth-engine] summary: ${pages.length} pages, ${tokensSeen} citation tokens checked, ` +
      `${vpTokensSeen} product-claim tokens checked, ${productClaimScans} product-claim shape scans, ` +
      `${failures} failure(s)`,
  );
  process.exit(failures > 0 ? 1 : 0);
}

// Run only when executed directly (tsx scripts/audit-learn-pages.ts) — the
// unit test imports the rule registry and loaders without triggering a run.
if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  main();
}
