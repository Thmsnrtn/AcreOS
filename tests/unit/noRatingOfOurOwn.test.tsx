// @vitest-environment jsdom
/**
 * No page's structured data carries a rating or review of our own (2027-01-01).
 *
 * The comparison pages carried a rating that no customer had given.
 *
 * Structured data is built in the client, in the server's page heads, in the
 * prerender script and by hand in HTML, so every source file under those roots
 * is read, by parse: a comment recording what was removed is never visited.
 * The rendered comparison pages and every shared builder are checked too.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as builders from "../../client/src/lib/jsonld-schemas";
import AcreosVsDealmachinePage from "../../client/src/pages/compare/acreos-vs-dealmachine";
import AcreosVsPropstreamPage from "../../client/src/pages/compare/acreos-vs-propstream";
import { ThemeProvider } from "../../client/src/contexts/theme-context";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { stripHtmlComments } from "../helpers/stripHtmlComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const ROOTS = ["client", "server", "shared", "script", "scripts"];
/** Words only a schema.org rating uses: forbidden wherever they appear. */
const RATING_WORDS = /\b(aggregateRating|reviewRating|ratingValue|bestRating|worstRating)\b/;
/** Ordinary words elsewhere (a county's reviews), a claim about us inside structured data. */
const IN_STRUCTURED_DATA = new Set(["review", "reviews", "reviewCount", "ratingCount", "starRating"]);
const RATING_TYPES = /^(https?:\/\/schema\.org\/)?(\w*Rating|\w*Review)$/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (["node_modules", "dist", "fonts", "images"].includes(e.name)) return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.(tsx?|mjs|js|html)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

const nameOf = (n: ts.PropertyName): string | null =>
  ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : ts.isComputedPropertyName(n) && ts.isStringLiteralLike(n.expression) ? n.expression.text : null;

/** Whether a text names the structured-data vocabulary, as a word of its own. */
const namesSchemaOrg = (text: string): boolean => text.split(/[^a-z.]+/i).some((word) => word === "schema.org");

/** What a file says that only a rating of our own would say. */
function ratingsIn(path: string, text: string): { buildsStructuredData: boolean; found: string[] } {
  if (path.endsWith(".html")) {
    const html = stripHtmlComments(text);
    const buildsStructuredData = namesSchemaOrg(html);
    const found = [...html.matchAll(/"(aggregateRating|reviewRating|ratingValue|review|reviews)"|itemprop="(\w*rating\w*|review)"/gi)].map((m) => m[0]);
    return { buildsStructuredData, found };
  }
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const keys: string[] = [];
  let buildsStructuredData = false;
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) {
      if (namesSchemaOrg(n.text)) buildsStructuredData = true;
      if (RATING_WORDS.test(n.text)) found.push(n.text.slice(0, 60));
    } else if (ts.isIdentifier(n) && RATING_WORDS.test(n.text)) {
      found.push(n.text);
    }
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      const name = nameOf(n.name);
      if (name && IN_STRUCTURED_DATA.has(name)) keys.push(name);
      if (name === "@type" && ts.isPropertyAssignment(n)) {
        const types: string[] = [];
        const read = (v: ts.Node): void => {
          if (ts.isStringLiteralLike(v)) types.push(v.text);
          ts.forEachChild(v, read);
        };
        read(n.initializer);
        found.push(...types.filter((t) => RATING_TYPES.test(t)).map((t) => `@type ${t}`));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return { buildsStructuredData, found: buildsStructuredData ? [...found, ...keys] : found };
}

describe("structured data never rates us", () => {
  it("in no source file", () => {
    const builds: string[] = [];
    const offenders: string[] = [];
    let read = 0;
    for (const path of ROOTS.flatMap((r) => sources(join(ROOT, r)))) {
      const text = readFileSync(path, "utf8");
      read++;
      // A parse per file is slow; one with none of these words has nothing to find.
      if (!/schema\.org|rating|review/i.test(text)) continue;
      const rel = relative(ROOT, path);
      const { buildsStructuredData, found } = ratingsIn(path, text);
      if (buildsStructuredData) builds.push(rel);
      if (found.length) offenders.push(`${rel}: ${found.join(", ")}`);
    }
    expect(offenders).toEqual([]);
    // The places that build it today, by hand, so a walk that loses one is seen.
    expect(read).toBeGreaterThan(1500);
    expect(builds).toEqual(expect.arrayContaining([
      "client/index.html",
      "client/src/lib/jsonld-schemas.ts",
      "client/src/pages/compare/ComparisonPage.tsx",
      "client/src/pages/help/kb-article.tsx",
      "client/src/pages/learn/county.tsx",
      "client/src/pages/learn/index.tsx",
      "client/src/pages/learn/state-vertical.tsx",
      "client/src/pages/tools/calculator.tsx",
      "client/src/pages/tools/parcel-check.tsx",
      "script/prerender.ts",
      "server/routes-public-parcel-report.ts",
      "server/services/publicLandPages.ts",
      "server/services/seo/serverHead.ts",
    ]));
  });

  it("and the reader sees one however it is written", () => {
    const sees = (code: string, path = "a.ts") => ratingsIn(path, code).found.length > 0;
    expect(sees(`const d = { "@context": "https://schema.org", review: { stars: 5 } };`)).toBe(true);
    expect(sees(`export const r = { "@type": "AggregateRating" };`)).toBe(true); // a helper of its own
    expect(sees(`export const r = { "@type": ["Thing", "Review"] };`)).toBe(true);
    expect(sees(`d["aggregateRating"] = five;`)).toBe(true);
    expect(sees(`d.aggregateRating = five;`)).toBe(true);
    expect(sees("const h = `<script>{\"reviewRating\": ${n}}</script>`;")).toBe(true);
    expect(sees(`const e = <span itemProp="ratingValue">5</span>;`, "a.tsx")).toBe(true);
    expect(sees(`<script>{"@context":"https://schema.org","aggregateRating":{}}</script>`, "a.html")).toBe(true);
    expect(sees(`// the "reviewRating" we removed\nconst d = { "@context": "https://schema.org", name: "x" };`)).toBe(false);
    expect(sees(`const county = { reviewCount: 3, title: "Rating" };`)).toBe(false);
  });
});

describe("what the pages hand to a search engine", () => {
  const RATED = /"\w*(Rating|Review)\w*"|\b(rating|review|ratingValue)s?\b/i;

  it("every shared builder", () => {
    const made = Object.entries(builders).flatMap(([name, make]) => (typeof make === "function" && make.length === 0 ? [[name, JSON.stringify((make as () => unknown)())]] : []));
    expect(made.length).toBeGreaterThanOrEqual(4);
    for (const [name, json] of made) expect(json, name).not.toMatch(RATED);
  });

  afterEach(() => document.head.querySelectorAll("script").forEach((s) => s.remove()));

  it.each([["DealMachine", AcreosVsDealmachinePage], ["PropStream", AcreosVsPropstreamPage]])("the %s comparison page, which also claims no time nobody measured", async (_name, Page) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<ThemeProvider><Page /></ThemeProvider>));
    const tags = [...document.head.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent ?? "");
    expect(tags.some((t) => t.includes('"@type":"Product"'))).toBe(true);
    for (const t of tags) expect(t).not.toMatch(RATED);
    expect(host.textContent).toContain("Recreate in-flight deals on the pipeline.");
    expect(host.textContent).not.toMatch(/most investors|under an hour|same day/i);
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
});
