// @vitest-environment jsdom
/**
 * DEFECT-0169 — a lead picker, lookup or count is not "the first page".
 *
 * The lead side of DEFECT-0168. Offers was repaired first (server search, by-id
 * identities). What remained, and is pinned here:
 *
 * - useLeads() claimed a 10,000-lead ceiling. It asked /api/leads/paginated
 *   for 250 a page; the route clamps `limit` to 100, so the real ceiling was
 *   40 × 100 = 4,000, and nothing told a caller the list had stopped.
 *   It now asks for what it is served, reports the server's `total`, and
 *   says `isPartial` when the list is shorter than the book.
 * - Built on that hook: the new-note borrower picker and the offer-letter
 *   seller picker (a lead past the ceiling could not be chosen), the notes
 *   list's borrower join (such a borrower printed as "Borrower #N"), and
 *   two campaign counts that showed the loaded length as the lead count.
 *   The pickers now search on the server (LeadCombobox), the join reads by
 *   id (useLeadsByIds), and the counts show the server's total.
 *
 * The register below holds every remaining client read of the lead list, each
 * with its reason, so a new picker or lookup on the first page fails here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

import { useLeads, useLeadsByIds, LEGACY_LEAD_CEILING } from "../../client/src/hooks/use-leads";
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

// ── Behaviour: the hook against a route that clamps like the real one ───────
const ROUTE_LIMIT_CLAMP = 100; // server/routes-leads.ts: Math.min(limit || 25, 100)

function serveBook(size: number) {
  const asked: number[] = [];
  const byId: number[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const one = url.pathname.match(/^\/api\/leads\/(\d+)$/);
    if (one) {
      const id = Number(one[1]);
      byId.push(id);
      return new Response(JSON.stringify({ id, firstName: "L", lastName: String(id) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    expect(url.pathname).toBe("/api/leads/paginated");
    const requested = Number(url.searchParams.get("limit")) || 25;
    asked.push(requested);
    const limit = Math.min(requested, ROUTE_LIMIT_CLAMP);
    const cursor = url.searchParams.get("cursor");
    const below = cursor ? Number(cursor) : size + 1; // ids size..1, newest first
    const first = below - 1;
    const data = [];
    for (let id = first; id >= 1 && data.length < limit; id--) data.push({ id });
    const lastId = data.length ? data[data.length - 1].id : 0;
    const hasMore = lastId > 1;
    return new Response(
      JSON.stringify({ data, nextCursor: hasMore ? String(lastId) : null, hasMore, total: size }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { asked, byId, fetchMock };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

function mount<T>(useIt: () => T): { current: T | undefined } {
  const out: { current: T | undefined } = { current: undefined };
  const Probe = () => {
    out.current = useIt();
    return null;
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>));
  return out;
}

async function until(pred: () => boolean) {
  for (let i = 0; i < 2000; i++) {
    if (pred()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  throw new Error("condition never held");
}

describe("DEFECT-0169 — useLeads() says how much of the book it holds", () => {
  it("asks for what the route serves, stops at an honest 4,000, and reports the rest", async () => {
    const book = serveBook(5_000);
    const r = mount(() => useLeads());
    await until(() => !!r.current && !r.current.isFetching && !r.current.hasNextPage && (r.current.data?.length ?? 0) > 0);

    expect(LEGACY_LEAD_CEILING).toBe(4_000);
    expect(book.asked.every((n) => n <= ROUTE_LIMIT_CLAMP)).toBe(true);
    expect(book.asked.length).toBe(40);
    expect(r.current!.data!.length).toBe(LEGACY_LEAD_CEILING);
    expect(r.current!.total).toBe(5_000);
    expect(r.current!.isPartial).toBe(true);
  });

  it("a book under the ceiling is whole, and says so", async () => {
    serveBook(150);
    const r = mount(() => useLeads());
    await until(() => !!r.current && !r.current.isFetching && !r.current.hasNextPage && (r.current.data?.length ?? 0) > 0);
    expect(r.current!.data!.length).toBe(150);
    expect(r.current!.total).toBe(150);
    expect(r.current!.isPartial).toBe(false);
  });

  it("useLeadsByIds reads each named lead once, by id, never from a list", async () => {
    const book = serveBook(5_000);
    const r = mount(() => useLeadsByIds([4_900, 3, 3, null, undefined, 0, -1]));
    await until(() => !!r.current && !r.current.isLoading && r.current.byId.size === 2);
    expect([...book.byId].sort((a, b) => a - b)).toEqual([3, 4_900]);
    expect(book.asked).toEqual([]);
    expect(r.current!.byId.get(4_900)?.lastName).toBe("4900");
  });
});

// ── Population: every client read of the lead list ──────────────────────────
const ROOT = resolve(__dirname, "../..");
const WHOLE_LIST_READERS: Record<string, string> = {
  "client/src/hooks/use-leads.ts": "defines useLeads (reports total/isPartial) and useLeadsPaginated",
  "client/src/components/record-pickers.tsx": "LeadCombobox: searched on the server (q), the chosen lead read by id",
  "client/src/components/lead-recipient-picker.tsx": "searched on the server (q), explicit pages, a choice survives paging",
  "client/src/pages/offers.tsx": "searched on the server (q), explicit pages, identities read by id",
  "client/src/pages/leads.tsx": "the paginated inventory page itself",
  "client/src/components/campaigns-content.tsx": "counts show the server's total; the send dialog says when its list is partial",
  "client/src/components/mobile/MobileLeadList.tsx": "local filters over the newest leads, labelled when partial",
  "client/src/pages/today.tsx": "a has-any boolean and a recent-capture check over the newest leads",
  "client/src/components/command-palette.tsx": "instant local matches while the server search runs",
  "client/src/pages/pipeline.tsx": "walks every page (fetchAllPages, to 20,000)",
  "client/src/components/dashboard/type-specific-widgets.tsx": "server totals; page-derived counts are labelled partial",
  "client/src/components/maps/PersonaMapStrip.tsx": "reads `total` only (pageSize=1)",
  "client/src/components/feature-hints.tsx": "reads `total` only (limit=0)",
};

// Every READ shape a lead-list read can take. A by-id read (`/api/leads/${id}`)
// is not a list read and does not match.
const LIST_URL = String.raw`["'\x60]\/api\/leads(?:\/paginated)?(?:\?[^"'\x60]*)?["'\x60]`;
const READ_SHAPES = new RegExp(
  [
    String.raw`\buseLeads\(\)`,
    String.raw`\buseLeadsPaginated\(`,
    String.raw`\b(?:fetch|fetchJsonArray|fetchAllPages|strictFetch|fetchJSON)(?:<[^<>()]*>)?\(\s*` + LIST_URL,
    String.raw`apiRequest\(\s*["']GET["']\s*,\s*` + LIST_URL,
    String.raw`new URL\(\s*` + LIST_URL,
    String.raw`\burl:\s*` + LIST_URL,
    String.raw`queryKey:\s*\[\s*["'\x60]\/api\/leads\?`,
  ].join("|"),
);

describe("DEFECT-0169 — no new picker, lookup or count on the first page", () => {
  const files = execSync("git ls-files 'client/src/*.ts' 'client/src/*.tsx'", { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const readers = files.filter((f) => READ_SHAPES.test(stripComments(readFileSync(resolve(ROOT, f), "utf8"))));

  it("the scan read the client tree (population floor)", () => {
    expect(files.length).toBeGreaterThan(700);
  });

  for (const planted of [
    `const { data: leads } = useLeads();`,
    `useQuery({ queryFn: () => fetchJsonArray<Lead>("/api/leads") });`,
    `await fetch('/api/leads?page=1&pageSize=100', { credentials: 'include' });`,
    `queryFn: () => fetchAllPages<Lead>("/api/leads")`,
    `await apiRequest("GET", "/api/leads?pageSize=100");`,
    `const url = new URL("/api/leads/paginated", window.location.origin);`,
    `{ key: 'leads', url: '/api/leads?page=1&pageSize=100' }`,
    `useQuery({ queryKey: ["/api/leads?limit=0"] })`,
    `const q = useLeadsPaginated({ page: 1, pageSize: 25 });`,
  ]) {
    it(`catches: ${planted.slice(0, 60)}`, () => {
      expect(READ_SHAPES.test(planted)).toBe(true);
    });
  }
  it("does not flag a by-id read", () => {
    expect(READ_SHAPES.test("await apiRequest(\"GET\", `/api/leads/${id}`)")).toBe(false);
    expect(READ_SHAPES.test("useLeadsByIds(notes.map((n) => n.borrowerId))")).toBe(false);
  });

  for (const f of Object.keys(WHOLE_LIST_READERS)) {
    it(`${f} is still a lead-list reader (register vacuity)`, () => {
      expect(readers).toContain(f);
    });
  }

  it("every lead-list read is registered with a reason", () => {
    expect(readers.filter((f) => !(f in WHOLE_LIST_READERS))).toEqual([]);
  });

  it("the repaired pickers and lookup stay off the list", () => {
    for (const f of ["client/src/pages/finance.tsx", "client/src/components/document-generator.tsx"]) {
      const src = stripComments(readFileSync(resolve(ROOT, f), "utf8"));
      expect(READ_SHAPES.test(src), `${f} reads the lead list again`).toBe(false);
      expect(src, `${f} picks its lead on the server`).toMatch(/<LeadCombobox\b/);
    }
    const finance = stripComments(readFileSync(resolve(ROOT, "client/src/pages/finance.tsx"), "utf8"));
    expect(finance).toMatch(/useLeadsByIds\(/);
  });

  it("campaign counts are the server's total, not the loaded length", () => {
    const src = stripComments(readFileSync(resolve(ROOT, "client/src/components/campaigns-content.tsx"), "utf8"));
    expect(src).not.toMatch(/\{leads\?\.length \|\| 0\}/);
    expect(src).not.toMatch(/leadCount = Array\.isArray\(leads\) \? leads\.length/);
    // 3 until 2026-12-31: the third was the old mail dialog, which ticked the
    // loaded leads. It now uses the paged recipient picker.
    expect(src.match(/total: leadTotal/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});
