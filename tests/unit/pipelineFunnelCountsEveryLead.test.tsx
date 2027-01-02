// @vitest-environment jsdom
/**
 * The Pipeline page's header counts every lead and every deal by the shared
 * lifecycle vocabulary (client/src/lib/pipelineFunnel.ts).
 *
 * Before: the funnel had no stage for `contacted` or `under_contract`, so
 * those leads counted nowhere; "active leads" in the header kept closed leads
 * while the Leads tab badge on the same page dropped them; and the deal
 * figures filtered on `dead` (not a deal status) and kept the legacy
 * `closing` among active deals, so a closed deal's money read as pipeline.
 *
 * The behaviour half renders the real page against a served book holding one
 * lead per status in LEAD_STATUSES and one deal per status in DEAL_STATUSES,
 * plus the values that sit in the columns but are not funnel states
 * (administrative, legacy). The book is built FROM the shared lists, so a
 * status added there is in the book here, and the totality test fails until
 * the funnel places it or names it as excluded.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import {
  ACTIVE_DEAL_STATUSES,
  ADMINISTRATIVE_DEAL_STATUSES,
  ADMINISTRATIVE_LEAD_STATUSES,
  CLOSED_DEAL_STATUSES,
  DEAL_STATUSES,
  LEAD_STATUSES,
  LEGACY_LEAD_STATUSES,
  TERMINAL_LEAD_STATUSES,
} from "../../shared/lifecycle/pipeline-status";
import { FUNNEL_EXCLUDED_LEAD_STATUSES, FUNNEL_STAGES } from "../../client/src/lib/pipelineFunnel";
import { dollarsCompact } from "../../client/src/lib/format";

vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/hooks/use-persona", () => ({ useTerm: (k: string) => k }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: () => {} }));
// The tabs' own pages are not under test, and are lazy on the real page.
vi.mock("@/pages/deals", () => ({ default: () => null }));
vi.mock("@/pages/leads", () => ({ default: () => null }));
vi.mock("@/pages/properties", () => ({ default: () => null }));
vi.mock("@/pages/campaigns", () => ({ default: () => null }));

import PipelinePage from "../../client/src/pages/pipeline";

describe("the funnel is total over the lead vocabulary", () => {
  it("every lead status is in exactly one stage, or named as excluded", () => {
    for (const status of LEAD_STATUSES) {
      const stages = FUNNEL_STAGES.filter((s) => s.statuses.includes(status)).map((s) => s.key);
      const excluded = FUNNEL_EXCLUDED_LEAD_STATUSES.includes(status);
      expect({ status, placements: stages.length + (excluded ? 1 : 0) }).toEqual({ status, placements: 1 });
    }
  });

  it("names only real statuses, and excludes only the dead", () => {
    const named = [...FUNNEL_STAGES.flatMap((s) => s.statuses), ...FUNNEL_EXCLUDED_LEAD_STATUSES];
    for (const s of named) expect(LEAD_STATUSES as readonly string[]).toContain(s);
    expect([...FUNNEL_EXCLUDED_LEAD_STATUSES]).toEqual(["dead"]);
  });
});

// ── Behaviour: the rendered page over a served book ──────────────────────────

const NON_FUNNEL_LEAD_VALUES = [...ADMINISTRATIVE_LEAD_STATUSES, ...LEGACY_LEAD_STATUSES];
const NON_FUNNEL_DEAL_VALUES = [...ADMINISTRATIVE_DEAL_STATUSES];
const LEGACY_CLOSED_DEAL_VALUES = CLOSED_DEAL_STATUSES.filter((s) => s !== "closed");

const leadBook = [...LEAD_STATUSES, ...NON_FUNNEL_LEAD_VALUES].map((status, i) => ({
  id: i + 1,
  status,
  score: null,
}));
// Each deal carries a distinct amount, in dollars, so the money tiles can only
// add up one way.
const dealStatuses = [...DEAL_STATUSES, ...LEGACY_CLOSED_DEAL_VALUES, ...NON_FUNNEL_DEAL_VALUES];
const dealBook = dealStatuses.map((status, i) => ({
  id: i + 1,
  status,
  acceptedAmount: 1000 * 2 ** i,
  updatedAt: new Date().toISOString(),
}));
const amountOf = (statuses: readonly string[]) =>
  dealBook.filter((d) => statuses.includes(d.status)).reduce((s, d) => s + d.acceptedAmount, 0);

function serve() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const page = Number(url.searchParams.get("page") ?? "1");
    const rows = url.pathname === "/api/leads" ? leadBook : url.pathname === "/api/deals" ? dealBook : null;
    if (!rows) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(page === 1 ? rows : []), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
}

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

async function renderPage(): Promise<HTMLElement> {
  vi.stubGlobal("fetch", serve());
  host = document.createElement("div");
  document.body.appendChild(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <PipelinePage />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 50 && !host.querySelector('[data-testid="pipeline-intelligence-header"]'); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  const header = host.querySelector('[data-testid="pipeline-intelligence-header"]');
  expect(header, "the header rendered").not.toBeNull();
  return host;
}

const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();

describe("the Pipeline page counts the whole book by the shared vocabulary", () => {
  it("the funnel's stages add up to every lead that has not died", async () => {
    const page = await renderPage();
    const funnel = page.querySelector('[aria-label^="Conversion funnel:"]');
    const label = funnel?.getAttribute("aria-label") ?? "";
    const counts = Object.fromEntries(
      FUNNEL_STAGES.map((s) => {
        const m = label.match(new RegExp(`${s.label} (\\d+)`));
        return [s.key, m ? Number(m[1]) : NaN];
      }),
    );
    expect(counts).toEqual({ new: 1, contacted: 4, qualifying: 2, accepted: 2, closed: 1 });
    const sum = Object.values(counts).reduce((a, b) => a + b, 0);
    expect(sum).toBe(LEAD_STATUSES.length - FUNNEL_EXCLUDED_LEAD_STATUSES.length);
  });

  it("'active leads' and the Leads tab badge are the same number: open funnel statuses only", async () => {
    const page = await renderPage();
    const open = LEAD_STATUSES.filter((s) => !(TERMINAL_LEAD_STATUSES as readonly string[]).includes(s)).length;
    expect(text(page.querySelector('[data-testid="pipeline-intelligence-header"]'))).toContain(`${open} active leads`);
    expect(text(page.querySelector('[data-testid="tab-leads"]'))).toContain(String(open));
  });

  it("active deals are ACTIVE_DEAL_STATUSES: the hero, the Board badge and the pipeline value", async () => {
    const page = await renderPage();
    const active = ACTIVE_DEAL_STATUSES.length;
    expect(text(page.querySelector('[data-testid="text-pipeline-title"]'))).toContain(`${active} active deals`);
    expect(text(page.querySelector('[data-testid="tab-board"]'))).toContain(String(active));
    // Each tile is two lines: the figure, then what it is.
    const tiles = [...page.querySelectorAll('[aria-label="Pipeline velocity metrics"] > div')].map((t) =>
      [...t.querySelectorAll("p")].map(text),
    );
    const pipelineDollars = amountOf(ACTIVE_DEAL_STATUSES);
    const closedDollars = amountOf(CLOSED_DEAL_STATUSES);
    expect(tiles).toContainEqual([dollarsCompact(pipelineDollars * 100), "in pipeline"]);
    expect(tiles).toContainEqual([dollarsCompact(closedDollars * 100), `${CLOSED_DEAL_STATUSES.length} closed`]);
  });

  // 2027-01-01: the header added agreed prices alone, so a book of offers had no value at all.
  it("an open deal is worth its agreed price, else its offer, and one with neither is counted", async () => {
    const kept = dealBook.splice(0);
    const at = new Date().toISOString();
    const header = async () => {
      const page = await renderPage();
      return {
        all: text(page.querySelector('[data-testid="pipeline-intelligence-header"]')),
        tile: [...page.querySelectorAll('[aria-label="Pipeline velocity metrics"] > div')]
          .map((t) => [...t.querySelectorAll("p")].map(text))
          .find((lines) => lines[1]?.includes("in pipeline")),
      };
    };
    const offered = (id: number, offerAmount: string | null, acceptedAmount: string | null) =>
      ({ id, status: "offer_sent", offerAmount, acceptedAmount, updatedAt: at }) as unknown as (typeof dealBook)[number];
    try {
      dealBook.push(offered(1, "10000.00", "12000.00"), offered(2, "10000.00", null), offered(3, "10000.00", "0"));
      const three = await header();
      expect(three.tile).toEqual(["$32.0K", "in pipeline"]);
      expect(three.all).toContain("$32.0K pipeline");
      act(() => root?.unmount());
      host?.remove();
      dealBook.push(offered(4, null, null));
      expect((await header()).tile).toEqual(["$32.0K", "in pipeline, 1 with no price"]);
      act(() => root?.unmount());
      host?.remove();
      dealBook.splice(0, 3);
      expect((await header()).tile).toEqual(["—", "in pipeline, 1 with no price"]);
    } finally {
      dealBook.splice(0);
      dealBook.push(...kept);
    }
  });

  // 2026-12-21: a close with no agreed price was summed as $0 without a word.
  it("a closed deal with no price is counted as one, not added as $0 in silence", async () => {
    const closedTile = async () => {
      const page = await renderPage();
      return [...page.querySelectorAll('[aria-label="Pipeline velocity metrics"] > div')]
        .map((t) => [...t.querySelectorAll("p")].map(text))
        .find((lines) => lines[1]?.includes("closed"));
    };
    dealBook.push({ id: 900, status: "closed", acceptedAmount: 0, updatedAt: new Date().toISOString() });
    try {
      const closed = CLOSED_DEAL_STATUSES.length + 1;
      expect(await closedTile()).toEqual([dollarsCompact(amountOf(CLOSED_DEAL_STATUSES) * 100), `${closed} closed, 1 with no price`]);
    } finally {
      dealBook.pop();
    }
  });
});
