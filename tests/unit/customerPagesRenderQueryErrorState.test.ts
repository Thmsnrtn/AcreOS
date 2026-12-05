/**
 * A customer page that loads data with useQuery must render the shared
 * QueryErrorState (with a retry) when the load fails.
 *
 * Why it matters: without an error branch a failed fetch falls through to the
 * empty state ("No tenants yet") — a false statement about the customer's own
 * data — or to a skeleton that never resolves. The shared component gives an
 * honest, retryable message and distinguishes offline / session / permission.
 *
 * POPULATION: every .tsx under client/src/pages that is not a founder page and
 * calls useQuery. Unit = the file (comment-stripped source), so a comment that
 * names the component cannot satisfy the rule. The population floor stops the
 * scan from silently emptying; per-member vacuity asserts the known-good
 * pages are both in the population and counted as covered.
 *
 * LIMIT, stated: the file is the unit, not the individual query. A page with
 * two queries and one error branch counts as covered. That is a floor, not a
 * proof that every query on the page has a branch.
 *
 * The count of uncovered pages may only SHRINK: lower the baseline in the same
 * commit that adds a branch. Never raise it.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const PAGES = path.resolve(__dirname, "../../client/src/pages");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : p.endsWith(".tsx") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(PAGES, p).split(path.sep).join("/");
const isFounderPage = (r: string) => r.split("/").some((seg) => seg.startsWith("founder"));

// A page the founder build mounts (client/src/founder-routes.tsx) and the customer
// App does not is a founder page whatever its file is called (agent-detail.tsx).
const importedPages = (file: string) =>
  new Set([...fs.readFileSync(path.resolve(__dirname, "../../client/src", file), "utf8").matchAll(/["']@\/pages\/([^"']+)["']/g)].map((m) => `${m[1]}.tsx`));
const founderMounted = importedPages("founder-routes.tsx");
const customerMounted = importedPages("App.tsx");
const isFounderOnly = (r: string) => isFounderPage(r) || (founderMounted.has(r) && !customerMounted.has(r));

const files = walk(PAGES).filter((p) => !isFounderOnly(rel(p)));
const scanned = files.map((p) => {
  const code = stripComments(fs.readFileSync(p, "utf8"));
  return {
    rel: rel(p),
    usesQuery: /\buseQuery\s*[<(]/.test(code),
    // QueryErrorFor is the page-level adapter over QueryErrorState (same module).
    rendersErrorState: /<QueryErrorState\b|<QueryErrorFor\b/.test(code),
  };
});
const population = scanned.filter((f) => f.usesQuery);
const uncovered = population.filter((f) => !f.rendersErrorState).map((f) => f.rel).sort();

/** The population on the tree this was written against (111). Floor, not equality. */
const POPULATION_FLOOR = 100;

/**
 * The pages still without <QueryErrorState>, each with the reason. A page not in
 * this map that uses useQuery without the component FAILS BY NAME; an entry whose
 * page now renders the component (or no longer exists / uses useQuery) FAILS as
 * stale. Remove an entry in the same commit that fixes its page. Never add one
 * for a page whose PRIMARY data load lacks an error branch.
 */
const REMAINING: Readonly<Record<string, string>> = {
  "help/kb.tsx": "Bespoke error state: EmptyState 'Couldn't load articles' with a Retry button wired to refetch (retry exists; only the component differs).",
  "settings/tax-identity.tsx": "Bespoke error state: EmptyState 'Couldn't load tax identity' with a 'Try again' button wired to refetch.",
  "welcome-back.tsx": "Standalone full-screen page outside the app shell; its failure state offers Home / dashboard links but no retry. Needs a layout decision, not a drop-in branch.",
  "command-center.tsx": "Only ancillary reads (suggestions, conversation list, current conversation) behind a chat shell; no primary list whose failure reads as an empty state. The Pax needs-you strip handles its own failure.",
  "pax.tsx": "Ancillary reads only (greeting message, usage limits, health, conversations); no primary data load.",
  "privacy-settings.tsx": "Status read and the data-sharing toggle are ancillary to the request forms; a failed read leaves the controls in their defaults and needs a design decision on gating them.",
  "onboarding-v2.tsx": "Wizard: reads are ancillary (import-job polling, AI-disclosure status, org name); a failure must not block onboarding and needs a flow decision.",
  "ccr-templates.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "county-detail.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "inspection-detail.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "seller-intent.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "settings/byok.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "settings/underwriting.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "wholesaler-state-rules.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "price-optimizer.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "field-notes-archive.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "help/kb-article.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "auction-worksheet.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "double-close.tsx": "DEFERRED for the customer bundle ceiling (scripts/bundle-budget.json, 7,820 KB): the full set of error branches measured +9.4 KB over main, +4.2 KB with these twelve left out. Add the branch (QueryErrorFor) in the PR that lands a bundle offset.",
  "outreach/mail/eddm.tsx": "The target-counties read feeds a picker inside a larger composer; failure needs a decision on whether the composer should still open.",
};

describe("customer pages with useQuery render QueryErrorState", () => {
  it("the scan reads a real population (it cannot silently empty)", () => {
    expect(files.length).toBeGreaterThan(150);
    expect(founderMounted.size, "founder-routes.tsx import parse emptied").toBeGreaterThan(40);
    expect(customerMounted.size, "App.tsx import parse emptied").toBeGreaterThan(80);
    expect(population.length).toBeGreaterThanOrEqual(POPULATION_FLOOR);
  });

  it("known-good pages are in the population and counted as covered", () => {
    const byName = new Map(population.map((f) => [f.rel, f]));
    for (const good of ["goals.tsx", "leases.tsx", "tenants.tsx", "rehabs.tsx", "settings/api-keys.tsx"]) {
      expect(byName.get(good), `${good} missing from the population`).toBeDefined();
      expect(byName.get(good)!.rendersErrorState, good).toBe(true);
    }
  });

  it("founder pages are excluded and customer pages are not", () => {
    expect(scanned.some((f) => f.rel.startsWith("founder"))).toBe(false);
    expect(scanned.some((f) => f.rel === "agent-detail.tsx"), "founder-mounted page leaked into the customer population").toBe(false);
    expect(scanned.some((f) => f.rel === "tenants.tsx")).toBe(true);
  });

  it("every page without an error state is a named, reasoned remainder", () => {
    const unnamed = uncovered.filter((r) => !(r in REMAINING));
    expect(
      unnamed,
      `Pages that call useQuery without rendering <QueryErrorState> and are not in REMAINING:\n${unnamed.join("\n")}\nAdd the error branch (QueryErrorState + refetch as retry); do not add to REMAINING.`,
    ).toEqual([]);
  });

  it("no remainder is stale: each still uses useQuery and still lacks the component", () => {
    const stale = Object.keys(REMAINING).filter((r) => !uncovered.includes(r));
    expect(stale, `Stale REMAINING entries (fixed, moved or deleted) — remove them:\n${stale.join("\n")}`).toEqual([]);
    expect(Object.keys(REMAINING).length).toBe(uncovered.length);
  });
});
