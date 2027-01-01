// @vitest-environment jsdom
/**
 * A property's facts say what the source was asked, and "Not checked" when it
 * didn't answer (2026-12-31).
 *
 * The screens said "Near BLM Land: No" from a field no lookup filled, "Nearest
 * Highway: N/A" and "Investment 50" from distances nobody looked up, "Yes (100%)"
 * wetlands from one point, and "Air Violations" for a count of permits. A
 * refresh where half the sources were silent said "Property enriched
 * successfully". The flood filter read the wrong record for some properties and
 * for every lead.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { Property } from "@shared/schema";
import { PropertyEnrichmentWidget, type EnrichmentData } from "@/components/property-enrichment-widget";
import { applyGisFiltersToLead, applyGisFiltersToProperty, countActiveGisFilters, GisFilters } from "@/components/gis-filters";
import { usePersistedGisFilters } from "@/hooks/use-persisted-gis-filters";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ResearchSummaryPanel } from "@/components/research-summary-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { refreshWords } from "@/lib/property-lookups";
import { openPropertyContext } from "../../server/ai/openPropertyContext";
import { keepEarlierReadings } from "../../server/services/property/earlierReadings";
import type { EnrichmentResult } from "../../server/services/propertyEnrichment";

vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (k: string) => k }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A row saved before this change, with every figure the lookups made up. */
const OLD = {
  hazards: { floodZone: "Zone X", floodRisk: "low", wetlandsPresent: true, wetlandsPercentage: 100 },
  infrastructure: { accessScore: 50 },
  water: { waterAvailabilityScore: 77 },
  stormHistory: { tornadoRisk: "high", hailRisk: "high" },
  publicLands: { nearBLM: false },
  transportation: { nearestHighwayMiles: 3, roadAccessScore: 61 },
  scores: { overallScore: 58, investmentScore: 63, developmentScore: 52, riskScore: 25 },
} as unknown as EnrichmentData;

let root: Root;
beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); localStorage.clear(); });
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; });
const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => document.body.textContent ?? "";
const show = (data: EnrichmentData) => act(async () => root.render(<PropertyEnrichmentWidget enrichmentData={data} />));

describe("the fact cards", () => {
  it("public land and highways: yes, no, and not checked are three different answers", async () => {
    await show({
      hazards: { floodZone: "Zone X", floodRisk: "low", wetlandsPresent: false },
      publicLands: { onBLM: true, onUSFS: false, onNPS: null },
      transportation: { highwaysWithin5Miles: ["I-40", "US-60"] },
    });
    expect(at("on-blm")!.textContent).toBe("Bureau of Land ManagementYes");
    expect(at("on-usfs")!.textContent).toBe("National forestNo");
    expect(at("on-nps")!.textContent).toBe("National parkNot checked");
    expect(at("card-public-lands")!.textContent).toContain("Asks about the pin only.");
    expect(at("highways")!.textContent).toBe("I-40, US-60");
    expect(at("card-transportation")!.textContent).toContain("doesn't show that the land has legal road access");
    expect(text()).toContain("None mapped at the pin");

    await show({ hazards: { floodRisk: "low" }, transportation: { highwaysWithin5Miles: [] } });
    expect(at("highways")!.textContent).toBe("None found");
    await show({ hazards: { floodRisk: "low" }, transportation: { highwaysWithin5Miles: null } });
    expect(at("highways")!.textContent).toBe("Not checked");
  });

  it("an EPA permit is called a permit, and a missing count isn't zero", async () => {
    await show({ hazards: { floodRisk: "low" }, epaFacilities: { totalCount: 31, superfundCount: 0, airPermitCount: 4, waterPermitCount: 2, hazWasteCount: 9, riskLevel: "medium", searchRadiusMiles: 3 } });
    const card = at("card-epa-facilities")!.textContent!;
    expect(card).toContain("All facilities31");
    expect(card).toContain("Air permits4");
    expect(card).toContain("Water permits2");
    expect(card).toContain("A permit isn't a violation.");
    expect(card).not.toMatch(/Violations|Superfund/);
    await show({ hazards: { floodRisk: "low" }, epaFacilities: { riskLevel: "low" } });
    expect(at("card-epa-facilities")!.textContent).toContain("All facilitiesNot checked");
  });

  it("an old row's made-up figures are not shown", async () => {
    await show(OLD);
    expect(text()).toContain("Mapped at the pin"); // vacuity: it rendered
    expect(at("score-risk-value")!.textContent).toContain("of 100");
    expect(text()).not.toMatch(/100%|58|63|52|61|77|Tornado|Hail|Storm|Infrastructure|Water Resources|Investment|Development/);
    // Its public land answer was under a name nothing filled in.
    expect(at("on-blm")!.textContent).toContain("Not checked");
    expect(at("highways")!.textContent).toBe("Not checked");
  });

  it("names the silent sources, and the day of a reading it still shows", async () => {
    await show({
      hazards: { floodZone: "Zone X", floodRisk: "low" },
      errors: { wetlands: "NWI: fetch failed", soil: "timeout" },
      kept: { soil: "2026-11-03T18:00:00.000Z" },
    });
    expect(at("silent-sources")!.textContent).toBe("No answer for wetlands.");
    expect(at("kept-readings")!.textContent).toMatch(/^Still showing an earlier reading for soil \(.*Nov.* 3.*2026.*\)\.$/);
    expect(text()).not.toMatch(/fetch failed|timeout/);
    await show({ hazards: { floodZone: "Zone X" } });
    expect(at("card-errors")).toBeNull();
  });
});

describe("the property page's research summary", () => {
  const summary = async (p: object) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(
      <QueryClientProvider client={client}><TooltipProvider>
        <ResearchSummaryPanel property={{ id: 7, organizationId: 1, county: "Navajo", state: "AZ", status: "prospect", ...p } as unknown as Property} />
      </TooltipProvider></QueryClientProvider>));
    client.clear();
  };
  afterEach(() => vi.unstubAllGlobals());

  it("warns about a high rating that is on file, whatever the diligence notes hold", async () => {
    await summary({ enrichmentData: { hazards: { floodRisk: "high", earthquakeRisk: "high", wildfireRisk: "low" } }, dueDiligenceData: { researchNotes: "x" } });
    expect(at("hazard-warning")!.textContent).toBe("Rated high riskFlood, Earthquake");
    await summary({ enrichmentData: { hazards: { floodRisk: "low" } } });
    expect(at("research-summary-panel")).not.toBeNull();
    expect(at("hazard-warning")).toBeNull();
  });
});

describe("what a refresh says", () => {
  it("is plain success only when every source answered", () => {
    expect(refreshWords({})).toEqual({ title: "Property facts updated", description: "Every source answered." });
    expect(refreshWords({ errors: { soil: "x", fema_nri: "y" } })).toEqual({ title: "Some sources didn't answer", description: "No answer for soil, FEMA county ratings." });
    expect(refreshWords({ errors: { soil: "x" }, kept: { soil: "2026-11-03" } }).description).toBe("No answer for soil. Earlier readings were kept where there were any.");
  });
});

describe("what a repeat look-up keeps", () => {
  it("is an earlier answer from the same place, never from another one", () => {
    const fresh = { latitude: 34.1, longitude: -110.2 } as EnrichmentResult;
    const saved = { latitude: "34.1", longitude: -110.2, enrichedAt: "2026-11-03T00:00:00Z", hazards: { floodRisk: "high" } };
    expect(keepEarlierReadings(fresh, saved).hazards).toEqual({ floodRisk: "high" });
    expect(keepEarlierReadings(fresh, { ...saved, latitude: 34.2 }).hazards).toBeUndefined();
    expect(keepEarlierReadings(fresh, { ...saved, longitude: -110.3 }).hazards).toBeUndefined();
  });
});

describe("the map filters", () => {
  const flood = { excludeFloodZones: true, lowHazardRiskOnly: false };
  const calm = { excludeFloodZones: false, lowHazardRiskOnly: true };

  it("read the looked-up record, whatever diligence notes the property has", () => {
    const wet = { enrichmentData: { hazards: { floodRisk: "high" } }, dueDiligenceData: { notes: "called the county" } };
    expect(applyGisFiltersToProperty(wet, flood)).toBe(false);
    expect(applyGisFiltersToProperty({ enrichmentData: { hazards: { floodZone: "AE" } } }, flood)).toBe(false);
    expect(applyGisFiltersToProperty({ enrichmentData: { hazards: { floodRisk: "low" } } }, flood)).toBe(true);
    expect(applyGisFiltersToProperty({ enrichmentData: null }, flood)).toBe(true);
    for (const hazards of [{ wildfireRisk: "high" }, { earthquakeRisk: "high" }, { overallRiskLevel: "high" }]) {
      expect(applyGisFiltersToProperty({ enrichmentData: { hazards } }, calm)).toBe(false);
      expect(applyGisFiltersToLead({ scoreFactors: { gisEnrichment: { hazards } } }, calm)).toBe(false);
    }
  });

  it("read a lead's readings where a lookup saves them, and where an older one did", () => {
    expect(applyGisFiltersToLead({ scoreFactors: { gisEnrichment: { hazards: { floodRisk: "high" } } } }, flood)).toBe(false);
    expect(applyGisFiltersToLead({ scoreFactors: { gisEnrichment: { floodZone: "AE" } } }, flood)).toBe(false);
    expect(applyGisFiltersToLead({ scoreFactors: { gisEnrichment: { hazards: { floodRisk: "low" } } } }, flood)).toBe(true);
  });

  it("a saved filter that is gone doesn't count as on, or hide anything", async () => {
    localStorage.setItem("acreos:gis-filters", JSON.stringify({ excludeFloodZones: true, nearInfrastructure: true, infrastructureDistanceMiles: 10, minimumInvestmentScore: 70 }));
    const seen: Array<ReturnType<typeof usePersistedGisFilters>["filters"]> = [];
    const Probe = () => { const { filters } = usePersistedGisFilters(); seen.push(filters); return <GisFilters filters={filters} onChange={() => undefined} activeFilterCount={countActiveGisFilters(filters)} />; };
    const { hook, searchHook } = memoryLocation({ path: "/properties" });
    await act(async () => root.render(<Router hook={hook} searchHook={searchHook}><TooltipProvider><Probe /></TooltipProvider></Router>));
    expect(seen.at(-1)).toEqual({ excludeFloodZones: true, lowHazardRiskOnly: false });
    expect(at("badge-gis-filter-count")!.textContent).toBe("1");
    await act(async () => at("button-toggle-gis-filters")!.click());
    expect(at("section-gis-filters")).not.toBeNull();
    expect(text()).not.toMatch(/Infrastructure|Investment/);
  });
});

describe("what Pax is told about the open property", () => {
  const told = (enrichmentData: unknown) => openPropertyContext({ id: 7, address: "1 Test Rd", sizeAcres: "10", state: "AZ", county: "Navajo", apn: "1-2", enrichmentData } as unknown as Property);

  it("has the income that is on file and leaves out what isn't", () => {
    const full = told({ demographics: { population: 1200, medianIncome: 48000 }, scores: { riskScore: 15, investmentScore: 50 }, hazards: { wetlandsPresent: false }, transportation: { highwaysWithin5Miles: ["I-40"] } });
    expect(full).toContain("Tract Median Income: $48,000");
    expect(full).toContain("Hazard risk score: 15 of 100, higher is riskier");
    expect(full).toContain("Wetlands: none mapped at the pin (the rest of the parcel wasn't checked)");
    expect(full).toContain("Highways within 5 miles: I-40. This doesn't show legal road access.");
    expect(full).not.toMatch(/investment/i);
    const bare = told({ demographics: { population: 1200 }, transportation: { highwaysWithin5Miles: null } });
    expect(bare).toContain("Tract Population: 1200");
    expect(bare).not.toMatch(/Income|undefined|\?%|Highways|Wetlands|score/);
    expect(told(null)).toContain("No enrichment data yet");
  });
});
