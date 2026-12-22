// @vitest-environment jsdom
/**
 * The Leads page's quality distribution renders the server's whole-book
 * figures, never a tally of the page on screen.
 *
 * `client/src/pages/leads.tsx` used to filter the rows of the current page
 * (25 by default) into tiers and print "Lead quality distribution — {n} total",
 * so a 3,000-lead book read "25 total" and its tier mix and overdue count were
 * one page's. The figures now come from `GET /api/leads/quality-distribution`
 * (counted in SQL: leadScoreSqlLockstep.realdb.test.ts).
 *
 * Part 1 renders the REAL component through the app's own default query
 * function against a scripted fetch, with figures no page could produce.
 * Part 2 parses leads.tsx (a parse never visits a comment) and pins that the
 * page renders the component and prints no distribution of its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { LeadQualityDistribution } from "../../client/src/components/leads/LeadQualityDistribution";
import { getQueryFn } from "../../client/src/lib/queryClient";
import type { LeadQualityDistribution as Figures } from "../../shared/leads/leadQualityTiers";

const FIGURES: Figures = { total: 3187, tiers: { A: 412, B: 905, C: 1270, D: 600 }, overdue: 1544 };

let requested: string[] = [];
let respond: () => Response;
let root: Root | null = null;
let host: HTMLDivElement;

beforeEach(() => {
  requested = [];
  respond = () => new Response(JSON.stringify(FIGURES), { status: 200, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return respond();
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  vi.unstubAllGlobals();
});

async function render(): Promise<void> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) } },
  });
  await act(async () => {
    root = createRoot(host);
    root.render(
      <QueryClientProvider client={client}>
        <LeadQualityDistribution />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !host.querySelector('[data-testid^="lead-quality"]'); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

describe("the lead quality distribution renders the server's book", () => {
  it("reads only the whole-book endpoint and prints its figures", async () => {
    await render();
    expect(requested).toEqual(["/api/leads/quality-distribution"]);
    expect(host.querySelector('[data-testid="lead-quality-total"]')?.textContent).toBe("3187");
    expect(host.querySelector('[data-testid="lead-quality-overdue"]')?.textContent).toBe("1544");
    const bar = host.querySelector('[role="img"]');
    expect(bar?.getAttribute("aria-label")).toBe("Quality distribution: 412 A-tier, 905 B-tier, 1270 C-tier, 600 D-tier");
  });

  it("an empty book renders nothing, and a failed read is an error, never an empty book", async () => {
    respond = () => new Response(JSON.stringify({ total: 0, tiers: { A: 0, B: 0, C: 0, D: 0 }, overdue: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
    await render();
    expect(host.querySelector('[data-testid="lead-quality-distribution"]')).toBeNull();
    expect(host.querySelector('[data-testid="lead-quality-distribution-error"]')).toBeNull();
    act(() => root?.unmount());
    root = null;

    respond = () => new Response(JSON.stringify({ error: "internal", message: "boom", statusCode: 500 }), { status: 500, headers: { "Content-Type": "application/json" } });
    await render();
    expect(host.querySelector('[data-testid="lead-quality-distribution-error"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="lead-quality-distribution"]')).toBeNull();
  });
});

describe("the Leads page renders the component and no distribution of its own", () => {
  const file = path.resolve(__dirname, "../../client/src/pages/leads.tsx");
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const rendered: string[] = [];
  const texts: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) rendered.push(node.tagName.getText(source));
    if (ts.isJsxText(node)) texts.push(node.getText(source));
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) texts.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);

  it("renders <LeadQualityDistribution /> exactly once", () => {
    expect(rendered.length).toBeGreaterThan(100); // vacuity: the parse read the page
    expect(rendered.filter((t) => t === "LeadQualityDistribution")).toHaveLength(1);
  });

  it("prints no 'quality distribution' or 'overdue for follow-up' copy itself", () => {
    expect(texts.length).toBeGreaterThan(100);
    expect(texts.filter((t) => /quality distribution|overdue for follow-up/i.test(t))).toEqual([]);
  });
});
