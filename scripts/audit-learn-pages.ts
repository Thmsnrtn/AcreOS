#!/usr/bin/env tsx
/**
 * Audit /learn/<vertical>/<state> public claims — citation coverage and
 * product-claim honesty.
 *
 * EXTENDED 2026-12-08 (bar (g) claims pass, founder ruling item 19) — Pass 3,
 * PRODUCT-CLAIM REGISTER: passes 1–2 only ever read § tokens, so a product
 * claim with no § in it was never checked. /learn/land-flipping/new-mexico
 * promised four capabilities that did not exist, TX a transfer-tax default
 * (Texas has none), AR/FL a statewide layer that was gated — all green here.
 * Pass 3 reads EVERY sentence of every valueProp, plus every sentence on the
 * page that names AcreOS or Pax, and requires it verbatim in
 * shared/governance/learnProductClaims.ts with code proof that resolves (or,
 * for a pure "does not" sentence, a disclaimer carrying a negation).
 *
 * REWORKED 2026-09-01. The original version was a gate that COULD NOT FAIL:
 * it token-matched every extracted claim against a "source" built from the
 * page's own body text, so every sentence verified against itself. A planted
 * "AcreOS guarantees a 900% return in 3 days under Tex. Fake Code §99.999"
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
 *
 * What this still does NOT prove: that the LEGAL prose is a correct reading
 * of the cited statutes. That is attorney review, same as everywhere else
 * in this repo. This gate keeps the pages honest about their OWN sourcing
 * and about the product; it does not practice law.
 *
 * Exit code: 0 = clean; 1 = any failure. Runs in CI (truth-engine:audit-learn).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { stripCommentsPreservingLines as stripComments } from "./lib/strip-comments.mjs";
import {
  LEARN_CAPABILITIES,
  LEARN_PRODUCT_CLAIMS,
  LEARN_PRODUCT_SUBJECT,
  LEARN_SENTENCE_SPLIT,
} from "../shared/governance/learnProductClaims";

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
function proseOf(c: LearnContent): string {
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

function loadAllContent(): LearnContent[] {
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

/** Every string on a page, sources excluded, with its JSON path. */
function pageStrings(o: unknown, path: string, out: Array<[string, string]>): void {
  if (typeof o === "string") { out.push([path, o]); return; }
  if (Array.isArray(o)) { o.forEach((v, i) => pageStrings(v, `${path}[${i}]`, out)); return; }
  if (o && typeof o === "object") {
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (k === "sources") continue;
      pageStrings(v, `${path}.${k}`, out);
    }
  }
}

/** The product-claim sentences of one page (Pass 3 population). */
export function productSentences(page: unknown): Array<{ path: string; sentence: string }> {
  const strings: Array<[string, string]> = [];
  pageStrings(page, "", strings);
  const out: Array<{ path: string; sentence: string }> = [];
  for (const [path, text] of strings) {
    for (const sentence of text.split(LEARN_SENTENCE_SPLIT)) {
      if (path === ".valueProp" || LEARN_PRODUCT_SUBJECT.test(sentence)) out.push({ path, sentence });
    }
  }
  return out;
}

const NEGATION = /\b(not|no|never|none|does not|doesn't|cannot)\b/i;

/** Pass 3 over the whole corpus; returns failure lines. Exported for the falsification test. */
export function auditProductClaims(
  pages: unknown[],
  register: typeof LEARN_PRODUCT_CLAIMS = LEARN_PRODUCT_CLAIMS,
  capabilities: typeof LEARN_CAPABILITIES = LEARN_CAPABILITIES,
  root: string = REPO_ROOT,
): { failures: string[]; sentencesSeen: number } {
  const failures: string[] = [];
  const seen = new Set<string>();
  let sentencesSeen = 0;
  for (const page of pages) {
    const c = page as LearnContent & { countySlug?: string };
    const pageId = c.vertical ? `${c.vertical}/${c.stateSlug}` : `county/${c.stateSlug}/${c.countySlug}`;
    for (const { path, sentence } of productSentences(page)) {
      sentencesSeen += 1;
      seen.add(sentence);
      if (!(sentence in register)) {
        failures.push(`/learn/${pageId}${path}: unregistered product claim — "${sentence.slice(0, 120)}…" ` +
          `(register it in shared/governance/learnProductClaims.ts with code proof, or rewrite it to what the code does)`);
      }
    }
  }
  const fileCache = new Map<string, string | null>();
  const codeOf = (file: string): string | null => {
    if (!fileCache.has(file)) {
      const full = join(root, file);
      fileCache.set(file, existsSync(full) ? stripComments(readFileSync(full, "utf8")) : null);
    }
    return fileCache.get(file) ?? null;
  };
  for (const [sentence, entry] of Object.entries(register)) {
    if (!seen.has(sentence)) failures.push(`[STALE] registered claim no longer on any page: "${sentence.slice(0, 120)}…"`);
    if ("disclaimer" in entry) {
      if (!NEGATION.test(sentence)) failures.push(`disclaimer entry carries no negation (a positive claim needs proof): "${sentence.slice(0, 120)}…"`);
      continue;
    }
    if (entry.capabilities.length === 0) failures.push(`claim registered with no capability: "${sentence.slice(0, 120)}…"`);
    for (const cap of entry.capabilities) {
      const proofs = capabilities[cap];
      if (!proofs || proofs.length === 0) { failures.push(`unknown capability "${String(cap)}" for "${sentence.slice(0, 80)}…"`); continue; }
      for (const p of proofs) {
        const code = codeOf(p.file);
        if (code === null) failures.push(`capability "${String(cap)}": proof file ${p.file} does not exist`);
        else if (!code.includes(p.contains)) failures.push(`capability "${String(cap)}": ${p.file} no longer contains ${JSON.stringify(p.contains)} (comments stripped)`);
      }
    }
  }
  return { failures, sentencesSeen };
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

    // Structure.
    if (c.sources.length < 2) pageFailures.push(`only ${c.sources.length} declared source(s)`);

    const mark = pageFailures.length === 0 ? "OK" : "FAIL";
    console.log(`[${mark}] /learn/${pageId}`);
    for (const f of pageFailures) console.log(`       ${f}`);
    failures += pageFailures.length;
  }

  // Pass 3 — every product sentence is registered with code proof.
  const pass3 = auditProductClaims(pages);
  for (const f of pass3.failures) console.error(`[PRODUCT-CLAIM] ${f}`);
  failures += pass3.failures.length;
  if (pass3.sentencesSeen < 40) { failures += 1; console.error(`[VACUOUS] product-claim pass saw only ${pass3.sentencesSeen} sentences`); }

  // Vacuity floors — a parser matching nothing reads exactly like a clean corpus.
  if (pages.length < 8) { failures += 1; console.error("[VACUOUS] fewer than 8 learn pages loaded"); }
  if (tokensSeen < 50) { failures += 1; console.error(`[VACUOUS] citation parser saw only ${tokensSeen} tokens`); }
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
      `${vpTokensSeen} product-claim tokens checked, ${pass3.sentencesSeen} product sentences checked, ${failures} failure(s)`,
  );
  process.exit(failures > 0 ? 1 : 0);
}

// Run as a CLI only; the falsification test imports auditProductClaims.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
