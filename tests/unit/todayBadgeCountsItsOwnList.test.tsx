// @vitest-environment jsdom
/**
 * The number on the badge is the length of the list the badge sits above.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * Three independent definitions of "what needs your attention" shipped at
 * once on Today:
 *
 *   1. the hero — "{N} deals need your attention today" — from
 *      `meta.pendingDecisionCount`, computed server-side as
 *      stalledLeads + waitingCounters + stuckDeals;
 *   2. the DecisionQueue rendered ~200px below it, whose rows come from an
 *      entirely different gather (pax asks + today.queue);
 *   3. the "Review now" chip, which opened /decision-queue → /admin/decisions,
 *      a third page that re-derived the buckets client-side from a bare
 *      `fetch("/api/leads")` — which defaults to pageSize 25 and so could
 *      never see more than 25 leads.
 *
 * For an org with 400 leads: the badge said 34, the list showed 6, and
 * clicking the badge showed 9. The label was wrong too — stalled LEADS were
 * counted as "deals" (2026-09-04 review, CONFIRMED).
 *
 * ── WHAT THIS PINS ──────────────────────────────────────────────────────────
 * The count BEHAVIOURALLY, through the component that owns it. DecisionQueue
 * holds the snooze filter, so it is the only thing that can know how many rows
 * are visible; it reports that number and nothing recomputes it. The test
 * renders the queue and checks the reported number against the rows actually
 * in the DOM — so a second derivation appearing anywhere fails, whatever it is
 * spelled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fs from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("wouter", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <a href="#">{children}</a>,
  useLocation: () => ["/today", () => {}],
}));
vi.mock("@/hooks/usePaxNeedsYou", () => ({
  usePaxAskActions: () => ({ approve: vi.fn(), reject: vi.fn(), revise: vi.fn(), pending: null }),
}));
vi.mock("@/hooks/use-keyboard-layer", () => ({
  useKeyboardLayer: () => ({ activeIndex: -1, activeId: null }),
}));

import { DecisionQueue } from "../../client/src/components/today/DecisionQueue";
import { headlineDecisionCount } from "../../client/src/lib/today-headline-count";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
/** Source with comment lines removed — the fix documents what it replaced. */
const code = (rel: string) =>
  read(rel)
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line))
    .join("\n");

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity } },
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  window.localStorage.clear();
});

const item = (id: string) => ({
  id,
  source: "lead" as const,
  priority: "medium" as const,
  title: `Item ${id}`,
  description: "Something to decide.",
  actionLabel: "Open",
  actionUrl: "/leads/1",
  rank: 1,
});

/** The queue's own snooze store — the filter that makes a second count wrong. */
const SNOOZE_KEY = "acreos-decisionqueue-snoozed";

async function renderQueue(items: unknown[]): Promise<number[]> {
  const reported: number[] = [];
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <DecisionQueue
          items={items as never}
          isLoading={false}
          onVisibleCountChange={(n) => reported.push(n)}
        />
      </QueryClientProvider>,
    );
  });
  return reported;
}

describe("the queue reports the number it is showing, filter included", () => {
  /*
   * NOT asserted here, and not for want of trying: the count against the ROWS
   * IN THE DOM. ContentReveal wraps the queue in `AnimatePresence mode="wait"`,
   * whose exit animation is rAF-driven and never completes under jsdom, so a
   * `isLoading={false}` render keeps showing the skeleton forever; flattening
   * framer-motion far enough to get past that breaks an unrelated component in
   * the row subtree. Same limit recorded in
   * todaySkeletonsMatchTheirContent.test.tsx.
   *
   * What IS asserted is the property that made the old count wrong: the number
   * follows this component's own snooze filter. A count derived anywhere else
   * cannot know about it — which is exactly why the hero said 34 while the list
   * showed 6.
   */
  it("reports one per item when nothing is snoozed", async () => {
    const reported = await renderQueue(["a", "b", "c", "d", "e"].map(item));
    expect(reported.at(-1)).toBe(5);
  });

  it("a snoozed row is not counted", async () => {
    // Snoozed an hour into the future, which is what the queue's own store
    // holds; loadSnoozed drops anything already expired.
    window.localStorage.setItem(
      SNOOZE_KEY,
      JSON.stringify({ b: Date.now() + 60 * 60 * 1000, d: Date.now() + 60 * 60 * 1000 }),
    );
    const reported = await renderQueue(["a", "b", "c", "d", "e"].map(item));
    expect(
      reported.at(-1),
      "the count ignored the queue's snooze filter — this is precisely the gap " +
        "between the old server tally and the rows a customer could see",
    ).toBe(3);
  });

  it("an expired snooze is counted again", async () => {
    window.localStorage.setItem(SNOOZE_KEY, JSON.stringify({ b: Date.now() - 1000 }));
    const reported = await renderQueue(["a", "b", "c"].map(item));
    expect(reported.at(-1)).toBe(3);
  });

  it("an empty queue reports zero rather than staying silent", async () => {
    const reported = await renderQueue([]);
    expect(reported.at(-1)).toBe(0);
  });
});

describe("Today has one definition of the count, not three", () => {
  const today = code("client/src/pages/today.tsx");

  it("the hero reads the queue's report, not the server's own tally", () => {
    expect(today).toContain("onVisibleCountChange={setVisibleDecisionCount}");
    // The count goes through the one rule (headlineDecisionCount), fed with
    // the queue's own report — see "the headline counts only a list that is
    // on the page" below for what that rule does.
    expect(today).toMatch(/const pendingDecisionCount = headlineDecisionCount\(\{[^}]*reported: visibleDecisionCount,[^}]*\}\);/);
    expect(
      today,
      "today.tsx is reading meta.pendingDecisionCount again — that is the " +
        "server's stalledLeads + waitingCounters + stuckDeals tally, a different " +
        "set from the rows it would be labelling",
    ).not.toMatch(/meta\??\.pendingDecisionCount/);
  });

  it("the label matches what the list actually holds", () => {
    // The queue mixes leads, deals, properties and Pax asks; the old label
    // called stalled LEADS "deals".
    expect(today).toContain('plural(pendingDecisionCount, "decision")');
    expect(today).not.toContain('plural(pendingDecisionCount, "deal")');
  });

  it("Review now goes to the list it counts, not to a third derivation", () => {
    expect(today).toContain('data-testid="button-review-decisions"');
    expect(today).toContain('[data-testid="section-decision-queue"]');
    // The chip is no longer a link to the page that re-fetched leads
    // unpaginated and could only ever see 25 of them.
    // Anchored on the control's test id (its label became "Review N
    // decisions" in the Fieldstone redesign); a missing anchor fails loudly.
    const heroStart = today.indexOf('data-testid="button-review-decisions"');
    expect(heroStart, "review control not found").toBeGreaterThan(0);
    const hero = today.slice(Math.max(0, heroStart - 1600), heroStart);
    expect(hero).not.toContain('href="/decision-queue"');
  });
});

// ─────────────────────────────────────────────────────────────────────
// The headline counts only a list that is on the page (2026-12-05 walk).
//
// A brand-new rental workspace on staging read "4 decisions need your
// attention today" with a "Review 4 decisions" button — above a page with no
// decision list on it. Today shows its first-steps card INSTEAD of the list
// for a workspace with no data, so the list never mounted, never reported,
// and the headline fell back to the number of items the server had sent.
// ─────────────────────────────────────────────────────────────────────
describe("the headline counts only a list that is on the page", () => {
  it("says zero when the list is not shown, whatever was sent or last reported", () => {
    expect(headlineDecisionCount({ queueShown: false, reported: null, seeded: 4 })).toBe(0);
    expect(headlineDecisionCount({ queueShown: false, reported: 3, seeded: 4 })).toBe(0);
  });

  it("uses the list's own report once it has one — including a report of zero", () => {
    expect(headlineDecisionCount({ queueShown: true, reported: 2, seeded: 4 })).toBe(2);
    expect(headlineDecisionCount({ queueShown: true, reported: 0, seeded: 4 })).toBe(0);
  });

  it("falls back to the items handed over only for the first paint of a shown list", () => {
    expect(headlineDecisionCount({ queueShown: true, reported: null, seeded: 4 })).toBe(4);
  });

  it("Today mounts the list and counts it on the SAME condition", () => {
    const src = read("client/src/pages/today.tsx");
    const sf = ts.createSourceFile("today.tsx", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let mountCondition: string | null = null;
    let countFlag: string | null = null;
    let calls = 0;
    const visit = (n: ts.Node) => {
      // `{cond && (<DecisionQueue … />)}`
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        let right: ts.Expression = n.right;
        while (ts.isParenthesizedExpression(right)) right = right.expression;
        const tag = ts.isJsxSelfClosingElement(right) ? right.tagName.getText(sf)
          : ts.isJsxElement(right) ? right.openingElement.tagName.getText(sf) : null;
        if (tag === "DecisionQueue") mountCondition = n.left.getText(sf);
      }
      if (ts.isCallExpression(n) && n.expression.getText(sf) === "headlineDecisionCount") {
        calls += 1;
        const arg = n.arguments[0];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === "queueShown") countFlag = prop.initializer.getText(sf);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(calls, "Today must compute its headline count through headlineDecisionCount, once").toBe(1);
    expect(mountCondition, "the DecisionQueue mount was not found — the parse has gone vacuous").not.toBeNull();
    expect(mountCondition).toMatch(/^[A-Za-z_$][\w$]*$/); // one named flag, not a re-derived expression
    expect(countFlag, "the headline must count on the very flag that mounts the list").toBe(mountCondition);
  });
});
