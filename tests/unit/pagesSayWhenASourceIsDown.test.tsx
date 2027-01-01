// @vitest-environment jsdom
/**
 * What a visitor reads on the public parcel report and the parcel check when a
 * government source is down. Both pages printed "FEMA NFHL returned no record
 * here" for an outage, and the report drew a score that left the source out.
 *
 * Also here: a report link that spelled the state out showed a page with only
 * its header.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const at = vi.hoisted(() => ({ params: {} as Record<string, string>, body: null as unknown, stream: null as unknown }));
vi.mock("wouter", () => ({
  useParams: () => at.params,
  useRoute: () => [true, at.params],
  useLocation: () => ["/", vi.fn()],
  useSearch: () => "",
  Link: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("../../client/src/lib/marketing-touch", () => ({ emitMarketingTouch: vi.fn(), getAnonymousId: () => "anon-test-1234" }));
vi.mock("../../client/src/lib/acquisition-utm", () => ({ capturePendingParcel: vi.fn(), captureAcquisitionUtm: vi.fn() }));
vi.mock("../../client/src/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("../../client/src/hooks/use-document-title", () => ({ usePageMeta: vi.fn(), useDocumentTitle: vi.fn() }));
vi.mock("../../client/src/components/seo/OpenGraph", () => ({ OpenGraph: () => null }));
vi.mock("../../client/src/components/parcels/use-parcel-stream", () => ({ useParcelStream: () => ({ state: at.stream, start: vi.fn(), reset: vi.fn() }) }));

// Built by a Vite plugin the tests do not load; only used for a link.
vi.mock("../../client/src/pages/learn/registry", () => ({ listLearnRoutes: () => [] }));

import PublicParcelReportPage from "../../client/src/pages/public-parcel-report";
import ParcelCheckPage from "../../client/src/pages/tools/parcel-check";
import { CmaPanel } from "../../client/src/components/deals/CmaPanel";
import { initialParcelStreamState } from "../../client/src/components/parcels/parcel-stream-reducer";

const DOWN = "We couldn't reach FEMA just now. Try again later.";

type Cat = { category: string; available: boolean; data: unknown; miss?: string | null; retrievedAt?: string | null; source?: string };
const fact = (c: Cat) => ({ source: "FEMA NFHL", sourceAsOf: null, classification: "authoritative", fromCache: false, confidence: null, ...c });

function report(categories: Cat[], lcs: Record<string, unknown> = {}) {
  return {
    found: true, generated: false, path: "/p/tx/travis/1", land: null,
    report: {
      id: 1, state: "TX", countySlug: "travis", countyLabel: "Travis", apn: "1", viewCount: 1,
      createdAt: "2026-12-01T12:00:00Z", refreshedAt: "2026-12-01T12:00:00Z",
      facts: {
        parcel: { apn: "1", state: "TX", county: "Travis", acres: 5, centroid: { lat: 30, lng: -97 }, countyAttributes: "not-redistributable", attribution: null, assessorData: null },
        categories: categories.map(fact),
      },
      lcs: { kind: "partial", basis: "government-data-only", scoredDimensions: 1, totalDimensions: 6, weightCoveredPct: 20, partialScore: 700, partialGrade: "B", dimensions: [], modelVersion: "t", computedAt: "2026-12-01T12:00:00Z", ...lcs },
    },
  };
}

let container: HTMLDivElement;
let root: Root;
let fetched: string[];

beforeEach(() => {
  fetched = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    fetched.push(String(url));
    return { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => at.body, text: async () => JSON.stringify(at.body) };
  }));
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function draw(page: React.ReactNode, until: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={qc}>{page}</QueryClientProvider>));
  for (let i = 0; i < 50 && !container.textContent?.includes(until); i++) {
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }
  return container.textContent ?? "";
}

describe("the public report", () => {
  beforeEach(() => void (at.params = { state: "tx", county: "travis", apn: "1" }));

  it("says a source could not be reached, and draws no score without it", async () => {
    at.body = report([{ category: "flood_zone", available: false, data: null, miss: "unreachable" }], {
      partialScore: null, partialGrade: null, waitingOn: ["FEMA NFHL"],
      dimensions: [{ key: "environmental", label: "Environmental", weight: 10, status: "locked", score: null, coverage: [], missing: [], sources: [], waitingOn: ["FEMA NFHL"] }],
    });
    const text = await draw(<PublicParcelReportPage />, "FEMA");
    expect(text).toContain(DOWN);
    expect(text).not.toContain("returned no record here");
    expect(text).toContain("No score right now");
    expect(container.querySelector('[data-testid="report-score-waiting"]')?.textContent).toContain(DOWN);
    expect(container.querySelector('[data-testid="report-dimension-environmental"]')?.textContent).toContain(DOWN);
  });

  it("says 'no record' only when the source answered", async () => {
    at.body = report([{ category: "flood_zone", available: false, data: null, miss: "no_record" }]);
    const text = await draw(<PublicParcelReportPage />, "FEMA");
    expect(text).toContain("FEMA NFHL returned no record here.");
    expect(text).not.toContain("couldn't reach");
    expect(text).toContain("700");
  });

  it("a check that is not available here is neither", async () => {
    at.body = report([{ category: "flood_zone", available: false, data: null, miss: "not_available" }]);
    const text = await draw(<PublicParcelReportPage />, "isn't available");
    expect(text).toContain("This check isn't available for this location.");
    expect(text).not.toMatch(/couldn't reach|returned no record/);
  });

  it("an earlier reading shown during an outage carries its own date", async () => {
    at.body = report([{ category: "flood_zone", available: true, data: { zone: "Zone X" }, miss: "unreachable", retrievedAt: "2026-10-05T17:00:00Z" }]);
    const text = await draw(<PublicParcelReportPage />, "FEMA");
    expect(text).toContain("Zone X");
    expect(text).toContain(`Read on Oct 5, 2026. ${DOWN}`);
  });

  it("when the county did not answer, it does not say there is no free record", async () => {
    at.body = { found: false, reason: "source_unreachable", message: "We couldn't reach the county's parcel records just now. Try again later.", land: null };
    const text = await draw(<PublicParcelReportPage />, "county's parcel records");
    expect(text).toContain("We can't show this parcel right now");
    expect(text).not.toContain("No free");
  });

  it("a link that spells the state out opens the same report", async () => {
    for (const [state, code] of [["texas", "tx"], ["new-mexico", "nm"]]) {
      fetched = [];
      at.params = { state, county: "travis", apn: "1" };
      at.body = report([{ category: "flood_zone", available: true, data: { zone: "Zone X" }, miss: null }]);
      expect(await draw(<PublicParcelReportPage />, "Zone X")).toContain("Zone X");
      expect(fetched.some((u) => u.toLowerCase().includes(`/${code}/travis/1`))).toBe(true);
    }
  });

  it("a link with no state in it says so instead of showing an empty page", async () => {
    at.params = { state: "nowhere", county: "travis", apn: "1" };
    expect(await draw(<PublicParcelReportPage />, "recognize")).toContain("We don't recognize the state in this link");
    expect(fetched.filter((u) => u.includes("parcel-report"))).toEqual([]);
  });
});

describe("the parcel check", () => {
  const show = (results: Cat[]) => {
    const tiles = results.map((r) => ({ category: r.category, status: r.available ? "resolved" : "missing", result: fact(r) }));
    const resolvedCount = results.filter((r) => r.available).length;
    at.stream = { ...initialParcelStreamState, phase: "done", tiles, resolvedCount, missingCount: tiles.length - resolvedCount, totalCount: tiles.length, coordinates: { lat: 30, lng: -97 }, lookupTimeMs: 10 };
    return draw(<ParcelCheckPage />, "FEMA");
  };

  it("tells an outage from 'no record'", async () => {
    let text = await show([{ category: "flood_zone", available: false, data: null, miss: "unreachable" }]);
    expect(text).toContain(DOWN);
    expect(text).not.toContain("returned no record here");
    expect(text).toContain("this is not a finding about the land");

    text = await show([{ category: "flood_zone", available: false, data: null, miss: "no_record" }]);
    expect(text).toContain("FEMA NFHL returned no record here.");
    expect(text).toContain("No federal source had a record here.");
    expect(text).not.toContain("couldn't reach");
  });

  it("dates an earlier reading shown during an outage", async () => {
    const text = await show([{ category: "flood_zone", available: true, data: { zone: "Zone X" }, miss: "unreachable", retrievedAt: "2026-10-05T17:00:00Z" }]);
    expect(text).toContain(`Read on Oct 5, 2026. ${DOWN}`);
  });
});

it("the CMA panel does not tell someone whose source is down to connect a key", async () => {
  at.body = { status: "unavailable", reason: "source_unreachable", message: "We couldn't get an answer from ATTOM just now. Try again later.", comps: [], valuation: null, subject: null };
  await draw(<CmaPanel dealId={1} />, "Run CMA");
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="button-run-cma"]')!.click());
  for (let i = 0; i < 50 && !container.querySelector('[data-testid="cma-unreachable"]'); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  expect(container.querySelector('[data-testid="cma-unreachable"]')?.textContent).toContain("We couldn't get an answer from ATTOM just now");
  expect(container.textContent).not.toContain("Connect your ATTOM");
  expect(container.querySelector('[data-testid="cma-retry-cta"]')).not.toBeNull();
});
