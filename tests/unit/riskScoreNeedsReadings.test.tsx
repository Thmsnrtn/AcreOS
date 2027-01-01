// @vitest-environment jsdom
/**
 * A risk score is worked out from hazard lookups. When none answered there is
 * no score (it was "0, low", in green); when some answered the screen names the
 * ones it was worked out without.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ results: {} as Record<string, unknown> }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/dataQualityMonitor", () => ({ recordSourceSuccess: vi.fn(), recordSourceFailure: vi.fn() }));
vi.mock("../../server/services/evidence/evidenceStore", () => ({ recordClaims: vi.fn() }));
vi.mock("../../server/services/data-source-broker", () => ({
  dataSourceBroker: {
    lookupMultiple: async (categories: string[]) => ({
      totalLookupTimeMs: 1,
      results: Object.fromEntries(categories.map((c) => [c, h.results[c]
        ? { success: true, data: h.results[c], source: { title: "Test" }, fallbacksUsed: [], lookupTimeMs: 1 }
        : { success: false, data: null, source: { title: "Test" }, fallbacksUsed: ["down"], lookupTimeMs: 1 }])),
    }),
  },
}));

import { PropertyEnrichmentWidget, type EnrichmentData } from "@/components/property-enrichment-widget";
import { PropertyCardFacts } from "@/components/properties/property-list-parts";
import { hazardRisk } from "@shared/property/hazardRisk";

vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (k: string) => k }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const enrich = async (results: Record<string, unknown>) => {
  h.results = results;
  const { propertyEnrichmentService } = await import("../../server/services/propertyEnrichment");
  return propertyEnrichmentService.enrichByCoordinates(35, -110);
};

describe("what the server writes", () => {
  // 2026-12-31: there is no investment, development or overall score any more. They
  // were worked out from distances no source returned, so every parcel scored alike.
  it("every lookup failed: no score of any kind", async () => {
    const r = await enrich({});
    expect(r.scores ?? {}).toEqual({});
    expect(r.hazards?.overallRiskLevel).toBeUndefined();
  });

  it("only flood and wetlands answered, both clear: a number, never \"low\"", async () => {
    const r = await enrich({ flood_zone: { zone: "Zone X", riskLevel: "low" }, wetlands: { hasWetlands: false } });
    expect(r.scores).toEqual({ riskScore: 0 });
    expect(r.hazards?.overallRiskLevel).toBeUndefined();
  });

  it("a high flood reading still counts", async () => {
    const r = await enrich({ flood_zone: { zone: "Zone AE", riskLevel: "high" } });
    expect([r.scores?.riskScore, r.hazards?.overallRiskLevel]).toEqual([30, "medium"]);
  });
});

describe("the rule", () => {
  it("all four clear is low; a flood reading of \"unknown\" is missing", () => {
    const clear = { floodRisk: "low", wetlandsPresent: false, earthquakeRisk: "low", wildfireRisk: "low" };
    expect(hazardRisk(clear)).toEqual({ score: 0, level: "low", missing: [] });
    expect(hazardRisk({ ...clear, floodRisk: "unknown" })).toEqual({ score: 0, level: null, missing: ["flood"] });
  });
});

describe("what the screens say", () => {
  let root: Root;
  beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); });
  afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; });
  const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  // Saved before the rule: every lookup failed and it still scored.
  const OLD = { hazards: { overallRiskScore: 0, overallRiskLevel: "low" }, scores: { overallScore: 55, investmentScore: 60, developmentScore: 50, riskScore: 0 } } as EnrichmentData;

  it("an old row with no readings: Unknown, and why, with no green", async () => {
    await act(async () => root.render(<PropertyEnrichmentWidget enrichmentData={OLD} />));
    // The old row's made-up scores are not shown at all (2026-12-31).
    expect(document.body.textContent).not.toMatch(/Investment|Development|Overall Score|55|60/);
    expect(at("score-risk-value")!.textContent).toBe("Unknown");
    expect(at("score-risk-value")!.className).not.toContain("acr-pos");
    expect(at("overall-risk-value")!.textContent).toBe("Unknown");
    expect(at("scores-missing")!.textContent).toBe("Risk couldn't be worked out: no reading for flood, wetlands, earthquake, wildfire.");
  });

  it("some readings: the score, and what it was worked out without", async () => {
    await act(async () => root.render(<PropertyEnrichmentWidget enrichmentData={{ ...OLD, hazards: { floodZone: "Zone AE", floodRisk: "high", wetlandsPresent: false } }} />));
    expect(at("score-risk-value")!.textContent).toBe("30 of 100, higher is riskier");
    expect(at("scores-missing")!.textContent).toBe("Risk is from the readings we have. Not checked: earthquake, wildfire.");
  });

  // 2026-12-31: the "Distress" badge was the land's own score, not the owner's. It is gone.
  it("the list card shows no score, with readings or without", async () => {
    const row = { id: 1, sizeAcres: "5", marketValue: "1000" };
    const withFacts = (enrichmentData: EnrichmentData) => ({ ...row, enrichmentData });
    await act(async () => root.render(<PropertyCardFacts property={withFacts(OLD)} />));
    expect(document.body.textContent).toContain("5"); // it rendered
    expect(document.body.textContent).not.toMatch(/Distress/);
    await act(async () => root.render(<PropertyCardFacts property={withFacts({ ...OLD, hazards: { floodRisk: "low" } })} />));
    expect(document.body.textContent).toContain("5");
    expect(document.body.textContent).not.toMatch(/Distress/);
  });
});
