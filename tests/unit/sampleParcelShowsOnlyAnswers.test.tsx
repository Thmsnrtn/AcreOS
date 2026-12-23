// @vitest-environment jsdom
/**
 * The built-in sample parcel is the first record a new user opens (staging
 * walk, 2026-12-21). Its federal lookups failed, so it opened on a warning, a
 * list of internal failure messages and a page of "Unknown". It now shows what
 * the sources answered and says once that some did not. A customer's own parcel
 * keeps every gap and every failure on screen.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SampleParcelPreview } from "@/components/maps/SampleParcelPreview";
import { PropertyEnrichmentWidget, type EnrichmentData } from "@/components/property-enrichment-widget";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FAILED = (cats: string[]) => Object.fromEntries(cats.map((c) => [c, "FEMA ArcGIS: fetch failed ENOTFOUND; usgs-fallback"]));
/** Flood answered; the rest of its card, soil's half, and whole sources did not. */
const PARTIAL: EnrichmentData = {
  hazards: { floodZone: "AE", floodRisk: "high", overallRiskScore: 30, overallRiskLevel: "medium" },
  environment: { soilType: "Brewster gravelly loam" },
  infrastructure: { accessScore: 50 },
  elevation: { elevationFeet: 3912, source: "USGS 3DEP" },
  scores: { overallScore: 58, investmentScore: 61, developmentScore: 50, riskScore: 30 },
  // 2026-12-21: was natural_hazards; earthquake and wildfire now come from FEMA's index and the Forest Service map.
  errors: FAILED(["wetlands", "fema_nri", "environmental", "climate"]),
};
const NOTHING: EnrichmentData = {
  scores: { overallScore: 55, investmentScore: 60, developmentScore: 50, riskScore: 0 },
  errors: FAILED(["flood_zone", "wetlands", "soil", "elevation"]),
};

let root: Root;
let host: HTMLElement;
const text = () => document.body.textContent ?? "";
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function openSample(body: EnrichmentData) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><SampleParcelPreview open onOpenChange={() => undefined} /></QueryClientProvider>);
  });
  await flush();
  await flush();
  return fetchMock;
}

beforeEach(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the sample parcel", () => {
  it("shows the answers, one plain line about the rest, and no unknowns, failures or guessed scores", async () => {
    const fetchMock = await openSample(PARTIAL);
    expect(text()).toContain("Brewster County");
    expect(text()).toContain("AE");
    expect(text()).toContain("Brewster gravelly loam");
    expect(text()).toContain("3,912");
    expect(text()).toContain("4 public sources didn't answer just now");
    expect(text()).not.toMatch(/Unknown|N\/A|ENOTFOUND|could not be fetched/);
    // Unanswered is not "No" and not zero.
    expect(text()).not.toContain("Wetlands Present");
    expect(text()).not.toContain("EPA Sites Nearby");
    // Worked out from sources that did not answer.
    expect(document.querySelector('[data-testid="card-scores"]')).toBeNull();
    expect(text()).not.toContain("Overall Risk");
    expect(document.querySelector('[data-testid="card-infrastructure"]')).toBeNull();

    await act(async () => { document.querySelector<HTMLElement>('[data-testid="button-sample-retry"]')!.click(); });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("says plainly when nothing answered, and offers another try", async () => {
    await openSample(NOTHING);
    expect(text()).toContain("The public records didn't answer just now");
    expect(document.querySelector('[data-testid="query-error-state-retry-button"]')).not.toBeNull();
    expect(text()).not.toMatch(/Unknown|\/100|ENOTFOUND/);
  });
});

describe("a customer's own parcel", () => {
  it("keeps the unknown fields and every failed source visible", async () => {
    await act(async () => { root.render(<PropertyEnrichmentWidget enrichmentData={PARTIAL} />); });
    expect(text()).toContain("Some data could not be fetched");
    expect(document.querySelectorAll('[data-testid="card-errors"] li')).toHaveLength(4);
    expect(text()).toContain("Wildfire");
    expect(text()).toContain("Unknown");
    expect(text()).not.toMatch(/Wetlands PresentNo/);
    expect(text()).toMatch(/Wetlands PresentUnknown/);
  });
});
