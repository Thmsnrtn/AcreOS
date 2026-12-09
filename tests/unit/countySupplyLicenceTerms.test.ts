/**
 * County Supply Board — licence derivation and gate enforcement.
 *
 * The board records licence terms onto county_gis_endpoints (migration
 * 0120's columns). These tests prove the recorded postures are the ones
 * the EXISTING gate enforces: decideCountyProcessing (the ownership
 * pipeline's storing decision) must process exactly the counties whose
 * recorded terms grant storing, and refuse the rest — no parallel gate.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/decisionsInbox", () => ({
  decisionsInboxService: { createDirectDecisionCard: vi.fn() },
}));

import {
  deriveLicenceTerms,
  endpointLicenceWrite,
  needsFounderCard,
} from "../../server/services/countySupply/countySupplyBoard";
import { decideCountyProcessing, type EndpointView } from "../../server/services/landData/countyPipeline";
import type { CountySupplyRecord } from "../../server/services/countySupply/countySupplyScores";

function rec(partial: Partial<CountySupplyRecord>): CountySupplyRecord {
  return {
    county: "Alpha",
    state: "CA",
    tier: 3,
    score: 50,
    classes: {
      internal: "unresolved",
      display: "unresolved",
      redistribution: "unresolved",
      resale: "unresolved",
      lookup: "unresolved",
    },
    priceUsd: null,
    priceKind: null,
    agreementRequired: false,
    vendor: "",
    dataForm: "unknown",
    determinationGrade: "DRAFT",
    friction: "unknown",
    parcels: null,
    scopeNote: "",
    sourcePack: "packs/CA/Alpha.md",
    ...partial,
  };
}

/** The endpoint row as the pipeline sees it AFTER a board recording. */
function endpointAfterRecording(record: CountySupplyRecord): EndpointView {
  const write = endpointLicenceWrite(deriveLicenceTerms(record));
  return {
    id: 1,
    state: record.state,
    county: record.county,
    baseUrl: "https://gis.example.com/arcgis/rest/services/Parcels/MapServer",
    layerId: "0",
    isActive: true,
    redistributable: write.redistributable,
    licenseSource: null,
  };
}

describe("deriveLicenceTerms", () => {
  it("live lookup requires BOTH a live-service form AND a granted lookup class", () => {
    const live = rec({ dataForm: "live-service", classes: { internal: "permitted", display: "permitted", redistribution: "permitted", resale: "permitted", lookup: "permitted_with_conditions" } });
    expect(deriveLicenceTerms(live).liveLookupAllowed).toBe(true);
    const download = rec({ dataForm: "download", classes: live.classes });
    expect(deriveLicenceTerms(download).liveLookupAllowed).toBe(false);
    const noLookup = rec({ dataForm: "live-service", classes: { ...live.classes, lookup: "unresolved" } });
    expect(deriveLicenceTerms(noLookup).liveLookupAllowed).toBe(false);
  });

  it("honours an explicit owner-names exclusion in the scope note", () => {
    const r = rec({ scopeNote: "Published layers only; owner names are not included in this grant." });
    expect(deriveLicenceTerms(r).ownerNames).toBe("excluded");
    expect(deriveLicenceTerms(rec({ scopeNote: "Full grant." })).ownerNames).toBe("unknown");
  });

  it("attribution friction marks attribution required", () => {
    expect(deriveLicenceTerms(rec({ friction: "attribution" })).attributionRequired).toBe(true);
    expect(deriveLicenceTerms(rec({ friction: "none" })).attributionRequired).toBe(false);
  });
});

describe("endpointLicenceWrite → the existing licence gate", () => {
  it("a granted Redistribution class records a posture the pipeline will store", () => {
    const r = rec({ classes: { internal: "permitted", display: "permitted", redistribution: "permitted", resale: "permitted", lookup: "permitted" } });
    const decision = decideCountyProcessing(r.state, r.county, [endpointAfterRecording(r)]);
    expect(decision.action).toBe("process");
  });

  it("a conditional Redistribution grant stores under the attribution posture", () => {
    const r = rec({ classes: { internal: "permitted", display: "permitted", redistribution: "permitted_with_conditions", resale: "unresolved", lookup: "unresolved" } });
    expect(endpointLicenceWrite(deriveLicenceTerms(r)).redistributable).toBe("attribution");
    expect(decideCountyProcessing(r.state, r.county, [endpointAfterRecording(r)]).action).toBe("process");
  });

  it("a prohibited Redistribution class records 'no' and the pipeline refuses to store", () => {
    const r = rec({ classes: { internal: "permitted", display: "permitted", redistribution: "prohibited", resale: "prohibited", lookup: "permitted" } });
    expect(endpointLicenceWrite(deriveLicenceTerms(r)).redistributable).toBe("no");
    const decision = decideCountyProcessing(r.state, r.county, [endpointAfterRecording(r)]);
    expect(decision).toMatchObject({ action: "refuse", code: "terms_forbid_storing" });
  });

  it("an unresolved Redistribution class stays review-required and the pipeline refuses", () => {
    const r = rec({});
    expect(endpointLicenceWrite(deriveLicenceTerms(r)).redistributable).toBe("review-required");
    const decision = decideCountyProcessing(r.state, r.county, [endpointAfterRecording(r)]);
    expect(decision).toMatchObject({ action: "refuse", code: "terms_forbid_storing" });
  });

  it("activation (live lookup) follows the lookup grant, never the storing grant alone", () => {
    const storeOnly = rec({ dataForm: "download", classes: { internal: "permitted", display: "permitted", redistribution: "permitted", resale: "permitted", lookup: "unresolved" } });
    expect(endpointLicenceWrite(deriveLicenceTerms(storeOnly)).activate).toBe(false);
    const live = rec({ dataForm: "live-service", classes: storeOnly.classes });
    expect(endpointLicenceWrite(deriveLicenceTerms({ ...live, classes: { ...live.classes, lookup: "permitted" } })).activate).toBe(true);
  });
});

describe("needsFounderCard — signatures and spend are founder-reserved", () => {
  it("$0 + no agreement needs no card", () => {
    expect(needsFounderCard(rec({ priceUsd: 0, priceKind: "none" }))).toBe(false);
    expect(needsFounderCard(rec({}))).toBe(false);
  });
  it("any price, or any agreement, requires the card", () => {
    expect(needsFounderCard(rec({ priceUsd: 0.1, priceKind: "per-request" }))).toBe(true);
    expect(needsFounderCard(rec({ agreementRequired: true }))).toBe(true);
  });
});
