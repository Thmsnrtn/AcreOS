/**
 * A due-diligence item is passed or failed only from an actual answer
 * (hunt 2026-12-21, land finding 1).
 *
 * Every case drives the REAL server output (the lookup routes and the lookup
 * service with its network failing) through the REAL rule the checklist writes
 * and reads by (shared/diligence/checklistLookups.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "u" }; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: 42 }; req.organizationId = 42; next(); },
}));
const getProperty = vi.fn();
vi.mock("../../server/storage", () => ({
  storage: {
    getProperty: (...a: unknown[]) => getProperty(...a),
    getDataSources: async () => [],
    getDataSourceCacheEntry: async () => undefined,
  },
}));
vi.mock("../../server/db", () => ({ db: {}, withTransaction: async (fn: any) => fn({}) }));
vi.mock("../../server/services/leadScoring", () => ({ leadScoringService: {} }));
vi.mock("../../server/services/propertyEnrichment", () => ({ propertyEnrichmentService: {} }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: vi.fn() }));
vi.mock("../../server/services/usury", () => ({ checkUsury: vi.fn() }));
vi.mock("../../server/services/dealHandoffService", () => ({
  getAllHandoffs: vi.fn(), getHandoffsForDeal: vi.fn(), initiateHandoff: vi.fn(), updateHandoffChecklist: vi.fn(), completeHandoff: vi.fn(),
}));
vi.mock("../../server/services/parcel", () => ({
  lookupParcelByAPN: async () => ({ found: false, error: "Parcel not found in any provider" }),
  lookupParcelByCoordinates: async () => ({ found: false, error: "Parcel not found in any provider" }),
}));

import { registerDealRoutes } from "../../server/routes-deals";
import {
  applyLookups,
  checklistProgress,
  readChecklistItem,
  setItemNotes,
  setItemStatus,
  type DiligenceItem,
  type DiligenceLookup,
} from "@shared/diligence/checklistLookups";
import { annotateEnvironmental, annotateEnvironmentalChecklist } from "../../server/services/checklistAnnotation";

const NOW = "2026-12-21T12:00:00.000Z";
const IDS = ["env-flood", "env-wetlands", "env-soil", "env-epa", "tax-history", "tax-back", "tax-sale"];
const fresh = (): DiligenceItem[] =>
  IDS.map((id) => ({ id, category: id.startsWith("tax") ? "taxes" : "environmental", name: id, status: "pending" }));
const byId = (items: DiligenceItem[], id: string) => items.find((i) => i.id === id)!;

const LOOKUPS: Array<[DiligenceLookup, string]> = [
  ["flood", "flood-zone"], ["wetlands", "wetlands"], ["soil", "soil"], ["environmental", "environmental"], ["tax", "tax"],
];
const PARCEL = { id: 7, organizationId: 42, apn: "104-32-016B", state: "AZ", county: "Navajo", latitude: null, longitude: null, parcelData: null };

let app: express.Express;
const fetchSpy = vi.fn();
beforeAll(() => {
  app = express();
  app.use(express.json());
  registerDealRoutes(app as never);
});
beforeEach(() => {
  fetchSpy.mockReset().mockRejectedValue(new Error("ECONNRESET"));
  vi.stubGlobal("fetch", fetchSpy);
});
const runAllAgainst = async (property: object) => {
  getProperty.mockResolvedValue(property);
  const runs = [];
  for (const [type, path] of LOOKUPS) {
    const res = await request(app).post(`/api/due-diligence/7/lookup/${path}`);
    expect(res.status, path).toBe(200);
    runs.push({ type, result: res.body });
  }
  return applyLookups(fresh(), runs, NOW);
};

describe("the real lookup routes, when nothing answers", () => {
  it("a parcel with no coordinates: every item stays open and says why", async () => {
    const items = await runAllAgainst(PARCEL);
    for (const id of IDS) {
      expect(byId(items, id).status, id).toBe("pending");
      expect(byId(items, id).lookupNote, id).toMatch(/^Not checked: /);
    }
    expect(byId(items, "env-wetlands").lookupNote).toMatch(/no map coordinates/);
    expect(byId(items, "tax-back").lookupNote).toMatch(/county treasurer/);
    expect(checklistProgress(items).percent).toBe(0);
  });

  it("every federal service down: every item stays open and says why", async () => {
    const items = await runAllAgainst({ ...PARCEL, latitude: "34.25", longitude: "-110.02" });
    expect(fetchSpy).toHaveBeenCalled();
    for (const id of IDS) expect(byId(items, id).status, id).toBe("pending");
    expect(byId(items, "env-wetlands").lookupNote).toMatch(/could not be reached/);
    expect(byId(items, "env-epa").lookupNote).toMatch(/could not be reached/);
    expect(byId(items, "env-soil").lookupNote).toMatch(/could not be reached/);
  });

  it("an annual tax amount is not a payment history: the three tax items stay open", async () => {
    getProperty.mockResolvedValue({ ...PARCEL, parcelData: { taxAmount: "182.50", source: "county_gis" } });
    const { body } = await request(app).post("/api/due-diligence/7/lookup/tax");
    expect(body.annualTax).toBe(182.5);
    expect(body.backTaxes).toBeNull();
    const items = applyLookups(fresh(), [{ type: "tax", result: body }], NOW);
    expect(["tax-history", "tax-back", "tax-sale"].map((id) => byId(items, id).status)).toEqual(["pending", "pending", "pending"]);
    expect(byId(items, "tax-history").lookupNote).toMatch(/Annual tax: \$182\.5.*Payment history not checked/);
  });

  it("Auto-annotate follows the same rule: unknown, with the reason, never 'likely clears'", async () => {
    getProperty.mockResolvedValue({ ...PARCEL, latitude: "34.25", longitude: "-110.02" });
    const down = await request(app).get("/api/due-diligence/7/annotations");
    getProperty.mockResolvedValue(PARCEL);
    const noCoords = await request(app).get("/api/due-diligence/7/annotations");
    for (const res of [down, noCoords]) {
      expect(res.status).toBe(200);
      for (const a of Object.values(res.body.annotations) as Array<{ verdict: string; summary: string }>) {
        expect(a.verdict).toBe("unknown");
        expect(a.summary).toMatch(/^Not checked: /);
      }
    }
  });
});

describe("an actual answer is written", () => {
  const nwi = (hasWetlands: boolean) => ({ hasWetlands, classification: hasWetlands ? "Riverine" : null, source: "NWI" });
  const tri = (n: number) => ({
    nearbySites: Array.from({ length: Math.min(n, 10) }, (_, i) => ({ name: `Plant ${i}` })), sitesWithinRadius: n,
    riskLevel: n > 5 ? "elevated" : n > 0 ? "low" : "none", source: "EPA TRI",
  });
  const status = (type: DiligenceLookup, result: unknown, id: string) => byId(applyLookups(fresh(), [{ type, result }], NOW), id).status;

  it("flood and wetlands pass, warn or fail by the reading", () => {
    expect(status("wetlands", nwi(false), "env-wetlands")).toBe("passed");
    expect(status("wetlands", nwi(true), "env-wetlands")).toBe("warning");
    expect(status("flood", { status: "mapped", zone: "Zone X", riskLevel: "low", source: "FEMA NFHL" }, "env-flood")).toBe("passed");
    expect(status("flood", { status: "mapped", zone: "Zone AE", riskLevel: "high", source: "FEMA NFHL" }, "env-flood")).toBe("failed");
    expect(status("flood", { status: "unmapped", zone: null, riskLevel: "unknown", source: "FEMA NFHL" }, "env-flood")).toBe("warning");
  });

  it("1 to 5 EPA facilities is a warning that counts them, not 'none nearby'", () => {
    const items = applyLookups(fresh(), [{ type: "environmental", result: tri(3) }], NOW);
    expect(byId(items, "env-epa")).toMatchObject({ status: "warning" });
    expect(byId(items, "env-epa").lookupNote).toMatch(/3 facilities within 3 miles/);
    const a = annotateEnvironmental(tri(3));
    expect(a.verdict).toBe("needs_attention");
    expect(a.summary).toMatch(/3 facilities within 3 miles/);
  });

  it("an empty Toxics Release Inventory answer cannot pass the Superfund item", () => {
    expect(status("environmental", tri(0), "env-epa")).toBe("pending");
    expect(annotateEnvironmentalChecklist({ environmental: tri(0) })["env-epa"].verdict).not.toBe("likely_clears");
  });

  it("a county treasurer's answer, when one exists, passes or fails the tax items", () => {
    const paid = { annualTax: 100, backTaxes: 0, lastPaidDate: "2026-10-01", taxSaleStatus: "none", source: "County treasurer" };
    const owed = { ...paid, backTaxes: 840, taxSaleStatus: "scheduled" };
    expect(["tax-history", "tax-back", "tax-sale"].map((id) => status("tax", paid, id))).toEqual(["passed", "passed", "passed"]);
    expect(["tax-history", "tax-back", "tax-sale"].map((id) => status("tax", owed, id))).toEqual(["failed", "failed", "failed"]);
  });
});

describe("checklists saved before the fix", () => {
  /** What the old panel saved for a parcel nobody checked. */
  const saved = (): DiligenceItem[] => {
    const patch: Record<string, Partial<DiligenceItem>> = {
      "env-flood": { status: "warning", notes: "Unknown (No coordinates)", researchData: { zone: "Unknown (No coordinates)", riskLevel: "unknown", source: "N/A" } },
      "env-wetlands": { status: "passed", notes: "No wetlands detected", researchData: { hasWetlands: false, percentage: 0, source: "Default (API Unavailable)" } },
      "env-epa": { status: "passed", notes: "No EPA Superfund sites nearby", researchData: { nearbySites: [{ name: "Smelter" }], sitesWithinRadius: 1, riskLevel: "low", source: "EPA TRI" } },
      "tax-history": { status: "passed", notes: "Annual tax: $null. Last paid: null", researchData: { annualTax: null, backTaxes: null, taxSaleStatus: "unknown", source: null } },
      "tax-back": { status: "passed", notes: "No back taxes" },
      "tax-sale": { status: "failed", notes: "Status: unknown" },
    };
    return fresh().map((i) => ({ ...i, ...patch[i.id] }));
  };

  it("read as not verified, without the false note, and count for nothing", () => {
    const items = saved();
    for (const id of IDS.filter((i) => i !== "env-soil")) {
      const read = readChecklistItem(byId(items, id), items);
      expect(read.status, id).toBe("not_verified");
      expect(read.notes, id).toBe("");
      expect(read.lookupNote, id).toBeTruthy();
    }
    expect(checklistProgress(items)).toEqual({ done: 0, total: 7, percent: 0 });
  });

  it("a saved pass that came from a real answer still reads as passed", () => {
    const items = fresh().map((i) =>
      i.id === "env-wetlands" ? { ...i, status: "passed", notes: "No wetlands detected", researchData: { hasWetlands: false, source: "NWI" } } : i);
    expect(readChecklistItem(byId(items, "env-wetlands"), items).status).toBe("passed");
  });

  it("a person's own status is trusted: set by hand with no lookup, or confirmed since", () => {
    const manual = fresh().map((i) => (i.id === "tax-back" ? { ...i, status: "passed", notes: "Treasurer: paid through 2026" } : i));
    expect(readChecklistItem(byId(manual, "tax-back"), manual).status).toBe("passed");
    const confirmed = setItemStatus(saved(), "tax-back", "passed", NOW);
    expect(readChecklistItem(byId(confirmed, "tax-back"), confirmed)).toMatchObject({ status: "passed", notes: "" });
  });

  it("a person's own failure is never softened to not verified", () => {
    const items = saved().map((i) => (i.id === "tax-sale" ? { ...i, notes: "On the May 3 sale list" } : i));
    expect(readChecklistItem(byId(items, "tax-sale"), items)).toMatchObject({ status: "failed", notes: "On the May 3 sale list" });
  });

  it("writing a note does not turn not verified back into passed", () => {
    const items = setItemNotes(saved(), "tax-back", "call the treasurer");
    expect(readChecklistItem(byId(items, "tax-back"), items)).toMatchObject({ status: "pending", notes: "call the treasurer" });
  });
});

describe("an unanswered lookup leaves a real decision alone", () => {
  it("a hand-set pass survives, with its note", () => {
    const before = setItemStatus(setItemNotes(fresh(), "tax-back", "Treasurer: paid"), "tax-back", "passed", NOW);
    const after = applyLookups(before, [{ type: "tax", result: { backTaxes: null, taxSaleStatus: "unknown", source: null } }], NOW);
    expect(byId(after, "tax-back")).toEqual(byId(before, "tax-back"));
  });
  it("a request that failed outright is an open item with a reason", () => {
    const after = applyLookups(fresh(), [{ type: "wetlands", error: "the lookup failed. Try again." }], NOW);
    expect(byId(after, "env-wetlands")).toMatchObject({ status: "pending", lookupNote: "Not checked: the lookup failed. Try again." });
  });
  it("the five lookups speak to all seven items, and an empty answer opens every one (vacuity)", () => {
    for (const result of [null, undefined, {}, [], "x"]) {
      const after = applyLookups(fresh(), LOOKUPS.map(([type]) => ({ type, result })), NOW);
      for (const i of after) {
        expect(i.status, i.id).toBe("pending");
        expect(i.lookupNote, i.id).toMatch(/^Not checked: /);
      }
    }
  });
});
