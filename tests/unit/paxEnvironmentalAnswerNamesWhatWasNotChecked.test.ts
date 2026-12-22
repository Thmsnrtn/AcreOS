/**
 * Pax's due-diligence answers read an unanswered lookup as no risk: with every
 * source down, `run_due_diligence` said "low: No significant risk factors
 * identified" (hunt 2026-12-21, land finding 1). Real agent and real skill;
 * only the lookup itself is stubbed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/storage", () => ({
  storage: { getProperty: async () => ({ id: 7, latitude: "34.25", longitude: "-110.02", state: "AZ", county: "Navajo" }) },
}));
let answers: Record<string, unknown> = {};
vi.mock("../../server/services/data-source-broker", () => ({
  dataSourceBroker: {
    lookup: async (category: string) => ({ source: { title: category, tier: "free" }, ...(answers[category] as object ?? { success: false, data: null }) }),
  },
}));
vi.mock("../../server/services/paxPause", () => ({ getPaxPauseState: async () => ({ paused: false }), paxPauseRefusalMessage: () => "paused" }));

import { ResearchIntelligenceAgent } from "../../server/services/core-agents";
import { SkillRegistry } from "../../server/services/agent-skills";

const agentRisk = async () => {
  const r = await new ResearchIntelligenceAgent().execute({ action: "run_due_diligence", parameters: { propertyId: 7 }, context: { organizationId: 42 } } as never);
  return (r.data as { riskAssessment: { level: string; factors: string[] } }).riskAssessment;
};
const skill = async (id: string) =>
  new SkillRegistry().executeSkill(id, { latitude: 34.25, longitude: -110.02 }, { organizationId: 42 } as never);

const CLEAR = {
  flood_zone: { success: true, data: { zone: "Zone X", riskLevel: "low" } },
  wetlands: { success: true, data: { hasWetlands: false } },
  environmental: { success: true, data: { superfundSites: [], riskLevel: "low" } },
};
beforeEach(() => { answers = {}; });

describe("Pax's environmental answers", () => {
  it("nothing answered: unknown, and each unchecked source is named", async () => {
    for (const risk of [await agentRisk(), ((await skill("lookupEnvironmental")).data as { riskAssessment: { level: string; factors: string[] } }).riskAssessment]) {
      expect(risk.level).toBe("unknown");
      expect(risk.factors.join(" ")).toMatch(/Not checked.*flood zone, wetlands, EPA facilities/);
      expect(risk.factors.join(" ")).not.toMatch(/No significant risk/);
    }
    expect((await skill("lookupEnvironmental")).message).toMatch(/gave no answer: flood zone, wetlands, EPA facilities/);
  });

  it("one source missing is enough to withhold 'low'", async () => {
    answers = { ...CLEAR, wetlands: { success: false, data: null } };
    expect((await agentRisk()).level).toBe("unknown");
  });

  it("all answered and clear: low, and it still says Superfund was not checked", async () => {
    answers = CLEAR;
    const risk = await agentRisk();
    expect(risk.level).toBe("low");
    expect(risk.factors.join(" ")).toMatch(/Superfund sites are a separate list and were not checked/);
  });

  it("a found risk is reported whatever else is missing", async () => {
    answers = { flood_zone: { success: true, data: { zone: "Zone AE", riskLevel: "high" } }, wetlands: { success: true, data: { hasWetlands: true } } };
    const risk = await agentRisk();
    expect(risk.level).toBe("high");
    expect(risk.factors).toContain("High flood risk zone");
    expect(risk.factors.join(" ")).toMatch(/Not checked.*EPA facilities/);
  });

  it("the EPA lookup does not report an empty facility list as 'no Superfund sites'", async () => {
    answers = CLEAR;
    const r = await skill("gis_environmental_lookup");
    expect(r.message).toMatch(/Superfund sites were not checked/);
    expect(r.message).not.toMatch(/0 Superfund/);
    expect((r.data as { superfundSitesChecked: boolean }).superfundSitesChecked).toBe(false);
  });
});
