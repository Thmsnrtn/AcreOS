/**
 * DEFECT-0126 — a due-diligence finding nobody checked is not clean.
 *
 * The dossier pods (server/services/dueDiligencePods.ts, run from the
 * properties page's "Generate AI dossier") each look a parcel up through the
 * data-source broker. When no source answered — no coordinates, or every
 * provider failing without throwing — each pod returned a CLEAN verdict:
 * title clear, taxes current, access legal ("Road Access"), zoning
 * "Agricultural/Residential", comps at $2,500/acre, and no environmental
 * concerns. Those became the green flags "Clear title", "Taxes current",
 * "Legal access confirmed", 100-point sub-scores, and the input to a
 * buy/pass recommendation — for a parcel nothing had examined.
 *
 * The file's own ERROR branches already said the right thing ("manual review
 * required"). These tests drive the real pods with the broker answering
 * nothing and assert the no-data branches now agree with them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));

const BROKER = vi.hoisted(() => ({
  answer: (_kind: string): { success: boolean; data?: Record<string, unknown> } => ({ success: false }),
}));
vi.mock("../../server/services/data-source-broker", () => ({
  DataSourceBroker: class {
    async lookup(kind: string) {
      return BROKER.answer(kind);
    }
  },
}));

const PROPERTY = vi.hoisted(() => ({
  row: { id: 11, organizationId: 5, latitude: "30.1", longitude: "-97.2", state: "TX", county: "Bastrop", sizeAcres: "12" } as Record<string, unknown> | null,
}));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => (PROPERTY.row ? [PROPERTY.row] : []) }),
      }),
    }),
  },
}));

const { dueDiligencePodService: pods } = await import("../../server/services/dueDiligencePods");

beforeEach(() => {
  BROKER.answer = () => ({ success: false });
});

describe("DEFECT-0126 — no data source answered", () => {
  it("title is NOT clear, and says it was not verified", async () => {
    const t = await pods.researchTitle(11, 5);
    expect(t.clear).toBe(false);
    expect(t.unverified).toBe(true);
  });

  it("taxes are NOT current", async () => {
    const t = await pods.researchTax(11, 5);
    expect(t.current).toBe(false);
    expect(t.unverified).toBe(true);
  });

  it("the parcel is NOT environmentally clean", async () => {
    const e = await pods.researchEnvironmental(11, 5);
    expect(e.clean).toBe(false);
    expect(e.unverified).toBe(true);
  });

  it("zoning is Unknown, not Agricultural/Residential", async () => {
    const z = await pods.researchZoning(11, 5);
    expect(z.current).toBe("Unknown");
    expect(z.allowedUses ?? []).toEqual([]);
    expect(z.unverified).toBe(true);
  });

  it("access is NOT legal", async () => {
    const a = await pods.researchAccess(11, 5);
    expect(a.legal).toBe(false);
    expect(a.unverified).toBe(true);
  });

  it("comps carry no price", async () => {
    const c = await pods.researchComps(11, 5);
    expect(c.pricePerAcre).toBeUndefined();
    expect(c.medianPrice).toBeUndefined();
    expect(c.trend).toBe("Unable to determine");
  });

  it("the recommendation raises a 'not verified' red flag and awards no green flag for unchecked facts", async () => {
    const findings = {
      titleStatus: await pods.researchTitle(11, 5),
      taxStatus: await pods.researchTax(11, 5),
      environmental: await pods.researchEnvironmental(11, 5),
      zoning: await pods.researchZoning(11, 5),
      access: await pods.researchAccess(11, 5),
      comps: await pods.researchComps(11, 5),
    };
    const scores = pods.calculateScores(findings);
    const rec = await pods.generateRecommendation(scores, findings);
    expect(rec.greenFlags).not.toContain("Clear title");
    expect(rec.greenFlags).not.toContain("Taxes current");
    expect(rec.greenFlags).not.toContain("Legal access confirmed");
    expect(rec.greenFlags).not.toContain("No environmental concerns");
    expect(rec.redFlags.join(" ")).toMatch(/Not verified.*title.*taxes.*environmental.*zoning.*access/);
    expect(scores.breakdown.titleScore).toBeLessThan(100);
    expect(scores.breakdown.accessScore).toBeLessThan(90);
  });
});

describe("DEFECT-0126 — a source that answered but said nothing about the question", () => {
  it("a parcel record with no lien or encumbrance fields does not make title clear", async () => {
    BROKER.answer = (kind) => (kind === "parcel_data" ? { success: true, data: { apn: "123-45", owner: "J. Doe" } } : { success: false });
    const t = await pods.researchTitle(11, 5);
    expect(t.clear).toBe(false);
    expect(t.unverified).toBe(true);
  });

  it("a tax record with no delinquency flag does not make taxes current", async () => {
    BROKER.answer = (kind) => (kind === "tax_assessment" ? { success: true, data: { assessedValue: 40000 } } : { success: false });
    const t = await pods.researchTax(11, 5);
    expect(t.current).toBe(false);
  });

  it("an access record with no legal flag is not legal access, and invents no road type", async () => {
    BROKER.answer = (kind) => (kind === "parcel_data" ? { success: true, data: { access: { easements: [] } } } : { success: false });
    const a = await pods.researchAccess(11, 5);
    expect(a.legal).toBe(false);
    expect(a.type).toBe("Unknown");
    expect(a.roadMaintenance).toBe("Unknown");
  });

  it("and a source that DOES answer is still believed", async () => {
    BROKER.answer = (kind) =>
      kind === "parcel_data"
        ? { success: true, data: { liens: [], encumbrances: [], access: { type: "Gravel", legal: true, maintenance: "County" } } }
        : kind === "tax_assessment"
          ? { success: true, data: { delinquent: false, amountDue: 0 } }
          : { success: false };
    expect((await pods.researchTitle(11, 5)).clear).toBe(true);
    expect((await pods.researchTax(11, 5)).current).toBe(true);
    const a = await pods.researchAccess(11, 5);
    expect(a.legal).toBe(true);
    expect(a.type).toBe("Gravel");
  });
});

describe("flood: an unmapped point is not clean, and a mapped low-risk X is (audit of 60ebfd9)", () => {
  it("FEMA answered 'unmapped' — a concern, not clean", async () => {
    BROKER.answer = (kind) =>
      kind === "flood_zone" ? { success: true, data: { status: "unmapped", zone: null, riskLevel: "unknown" } } : { success: false };
    const e = await pods.researchEnvironmental(11, 5);
    expect(e.clean).toBe(false);
    expect((e.concerns ?? []).join(" ")).toMatch(/not mapped/i);
  });

  it("a mapped Zone X at low risk raises no flood concern (the label is 'Zone X', not 'X')", async () => {
    BROKER.answer = (kind) =>
      kind === "flood_zone" ? { success: true, data: { status: "mapped", zone: "Zone X", riskLevel: "low" } } : { success: false };
    const e = await pods.researchEnvironmental(11, 5);
    expect((e.concerns ?? []).some((c) => /flood/i.test(c))).toBe(false);
  });

  it("Zone AE is a concern", async () => {
    BROKER.answer = (kind) =>
      kind === "flood_zone" ? { success: true, data: { status: "mapped", zone: "Zone AE", riskLevel: "high" } } : { success: false };
    const e = await pods.researchEnvironmental(11, 5);
    expect((e.concerns ?? []).join(" ")).toMatch(/Zone AE/);
  });
});

/**
 * Environmental, in the names the lookups use (2026-12-31). The step read
 * `wetlandPercent` and `hazards`; neither lookup returns either, so a mapped
 * wetland and a parcel among polluters both came out "Clean".
 */
describe("environmental reads what the lookups return, and is clean only when all three answered", () => {
  const flood = { status: "mapped", zone: "Zone X", riskLevel: "low" };
  const dry = { hasWetlands: false, classification: null, percentage: 0 };
  const quiet = { superfundSites: [], riskLevel: "low", echoFacilitiesWithViolations: 0, ustSitesNearby: 0 };
  const answering = (answers: Record<string, Record<string, unknown> | null>) => {
    BROKER.answer = (kind) => (answers[kind] ? { success: true, data: answers[kind]! } : { success: false });
    return pods.researchEnvironmental(11, 5);
  };

  it("all three answered and found nothing: clean", async () => {
    const e = await answering({ flood_zone: flood, wetlands: dry, environmental: quiet });
    expect(e).toMatchObject({ clean: true, concerns: [], wetlands: false });
    expect(e.unverified).toBeFalsy();
  });

  it("a wetland mapped at the pin is a concern", async () => {
    const e = await answering({ flood_zone: flood, wetlands: { hasWetlands: true, classification: "Freshwater Pond", percentage: 100 }, environmental: quiet });
    expect(e).toMatchObject({ clean: false, wetlands: true });
    expect(e.concerns).toEqual(["Wetlands mapped at the property's pin (Freshwater Pond)"]);
  });

  it("EPA's lists nearby are concerns, by their own names and not as Superfund sites", async () => {
    const e = await answering({ flood_zone: flood, wetlands: dry, environmental: { ...quiet, superfundSites: [{}, {}], echoFacilitiesWithViolations: 4, ustSitesNearby: 1 } });
    expect(e.clean).toBe(false);
    expect(e.concerns).toEqual([
      "On EPA's toxic release list within 3 miles: 2",
      "EPA-permitted facilities in violation within 3 miles: 4",
      "Underground storage tank sites within 1 mile: 1",
    ]);
    expect(e.concerns!.join(" ")).not.toMatch(/superfund/i);
  });

  it("the list stops at ten, and says so", async () => {
    const e = await answering({ flood_zone: flood, wetlands: dry, environmental: { ...quiet, superfundSites: Array(10).fill({}) } });
    expect(e.concerns).toEqual(["On EPA's toxic release list within 3 miles: 10 or more"]);
  });

  it.each([
    ["flood_zone", "flood zone"],
    ["wetlands", "wetlands"],
    ["environmental", "EPA sites"],
  ])("%s silent and the rest quiet: not checked, never clean", async (silent, name) => {
    const e = await answering({ flood_zone: flood, wetlands: dry, environmental: quiet, [silent]: null });
    expect(e).toMatchObject({ clean: false, unverified: true });
    expect(e.concerns).toEqual([`Not checked: ${name}`]);
  });

  // The EPA lookup asks three services and leaves the last two empty when
  // theirs is down (2026-12-31 audit: that came out "clean, 100 of 100").
  it.each([
    ["the facilities in violation", { echoFacilitiesWithViolations: null }, ["Not checked: EPA facilities in violation"]],
    ["the storage tanks", { ustSitesNearby: null }, ["Not checked: underground storage tanks"]],
    ["both", { echoFacilitiesWithViolations: null, ustSitesNearby: null }, ["Not checked: EPA facilities in violation", "Not checked: underground storage tanks"]],
  ])("EPA answered without %s: not checked, never clean", async (_what, gap, concerns) => {
    const environmental = { ...quiet, ...gap, note: "lookup unavailable" };
    const e = await answering({ flood_zone: flood, wetlands: dry, environmental });
    expect(e).toMatchObject({ clean: false, unverified: true });
    expect(e.concerns).toEqual(concerns);
    // A finding from the services that did answer still stands beside it.
    const found = await answering({ flood_zone: flood, wetlands: dry, environmental: { ...environmental, superfundSites: [{}] } });
    expect(found.unverified).toBeFalsy();
    expect(found.concerns).toEqual(["On EPA's toxic release list within 3 miles: 1", ...concerns]);
  });

  it("only part of EPA answered and nothing else: says which parts were not checked", async () => {
    const e = await answering({ flood_zone: null, wetlands: null, environmental: { ...quiet, ustSitesNearby: null } });
    expect(e.unverified).toBe(true);
    expect(e.concerns).toEqual(["Not checked: flood zone", "Not checked: wetlands", "Not checked: underground storage tanks"]);
  });

  it("a wetlands reading that could not be taken is not an answer", async () => {
    const e = await answering({ flood_zone: flood, wetlands: { hasWetlands: null, classification: null, percentage: null }, environmental: quiet });
    expect(e).toMatchObject({ clean: false, unverified: true });
    expect(e.concerns).toEqual(["Not checked: wetlands"]);
  });

  it("a finding stands when another source is silent, and the silence is named", async () => {
    const e = await answering({ flood_zone: null, wetlands: { hasWetlands: true }, environmental: quiet });
    expect(e.clean).toBe(false);
    expect(e.unverified).toBeFalsy();
    expect(e.concerns).toEqual(["Wetlands mapped at the property's pin", "Not checked: flood zone"]);
  });
});

describe("silence from the other sources", () => {
  it("a zoning record that names no zone is not an answer", async () => {
    BROKER.answer = (kind) => (kind === "zoning" ? { success: true, data: { lastUpdated: "2026-12-31" } } : { success: false });
    expect((await pods.researchZoning(11, 5)).unverified).toBe(true);
  });

  it("no sales source is not 'no sales found'", async () => {
    const c = await pods.researchComps(11, 5);
    expect(c.unverified).toBe(true);
    expect(c.salesCount).toBeUndefined();
  });
});
