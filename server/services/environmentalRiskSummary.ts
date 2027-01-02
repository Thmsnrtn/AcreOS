/**
 * The one risk summary over a set of environmental lookups, used by Pax's
 * due-diligence and environmental answers.
 *
 * Until 2026-12-21 both callers kept their own copy, and both read an
 * unanswered lookup as no risk: with every source down the answer was
 * "low risk: no significant risk factors identified". A lookup that did not
 * answer is now named, and with nothing found the level is "unknown" until
 * every requested lookup has answered.
 */

interface LookupOutcome {
  success?: boolean;
  data?: { riskLevel?: unknown; hasWetlands?: unknown; superfundSites?: unknown; facilityCount?: unknown } | null;
}

const NAMES: Record<string, string> = {
  flood_zone: "flood zone",
  wetlands: "wetlands",
  environmental: "EPA facilities",
};

export interface EnvironmentalRiskSummary {
  level: "low" | "medium" | "high" | "unknown";
  score: number;
  factors: string[];
  notChecked: string[];
}

export function summarizeEnvironmentalRisk(
  results: Record<string, unknown>,
  requested: readonly string[],
): EnvironmentalRiskSummary {
  const found: string[] = [];
  const answered: string[] = [];
  const notChecked: string[] = [];
  let score = 0;

  for (const category of requested) {
    const name = NAMES[category];
    if (!name) continue; // soil and the rest carry no risk reading
    const outcome = results[category] as LookupOutcome | undefined;
    const data = outcome?.success ? outcome.data : null;
    const hasAnswer =
      category === "wetlands"
        ? typeof data?.hasWetlands === "boolean"
        : data?.riskLevel === "low" || data?.riskLevel === "medium" || data?.riskLevel === "high";
    if (!data || !hasAnswer) {
      notChecked.push(name);
      continue;
    }
    answered.push(name);
    if (category === "flood_zone" && data.riskLevel === "high") {
      found.push("High flood risk zone");
      score += 3;
    } else if (category === "flood_zone" && data.riskLevel === "medium") {
      found.push("Moderate flood risk");
      score += 1;
    } else if (category === "wetlands" && data.hasWetlands === true) {
      found.push("Wetlands present on property");
      score += 2;
    } else if (category === "environmental" && data.riskLevel !== "low") {
      const listed = Array.isArray(data.superfundSites) ? data.superfundSites.length : 0;
      const count = typeof data.facilityCount === "number" ? data.facilityCount : listed;
      found.push(`EPA Toxics Release Inventory facilities nearby${count > 0 ? ` (${count})` : ""}`);
      if (data.riskLevel === "high") score += 2;
    }
  }

  const level = score >= 4 ? "high" : score >= 2 ? "medium" : notChecked.length > 0 || answered.length === 0 ? "unknown" : "low";
  const factors = [...found];
  if (found.length === 0 && answered.length > 0) factors.push(`No risk found in what was checked: ${answered.join(", ")}`);
  if (notChecked.length > 0) factors.push(`Not checked, no answer from the source: ${notChecked.join(", ")}`);
  if (answered.includes(NAMES.environmental)) factors.push("EPA Superfund sites are a separate list and were not checked");
  if (factors.length === 0) factors.push("No risk lookup was run");
  return { level, score, factors, notChecked };
}
