/**
 * What Pax is told about the property someone has open.
 *
 * A reading that isn't on file is left out, never filled in. Until 2026-12-31
 * the income line read a field no lookup writes, so it said "N/A" while the
 * figure sat in the record, and the scores line carried development and
 * investment scores worked out from distances nobody had looked up.
 */
import type { Property } from "@shared/schema";
import type { EnrichmentResult } from "../services/propertyEnrichment";

export function openPropertyContext(property: Property): string {
  const lines = [
    `\n\n--- ACTIVE PROPERTY CONTEXT (ID: ${property.id}) ---`,
    `Address: ${property.address || "N/A"}`,
    `Size: ${property.sizeAcres ? `${property.sizeAcres} acres` : "N/A"}`,
    `State: ${property.state || "N/A"}, County: ${property.county || "N/A"}`,
    `APN: ${property.apn || "N/A"}`,
  ];
  const facts = property.enrichmentData as Partial<EnrichmentResult> | null;
  if (!facts) {
    lines.push("(No enrichment data yet — use research_property to fetch it.)");
  } else {
    if (typeof facts.completenessScore === "number") lines.push(`Enrichment Completeness: ${facts.completenessScore}%`);
    if (facts.hazards?.floodZone) lines.push(`Flood Zone: ${facts.hazards.floodZone}`);
    if (facts.environment?.soilType) lines.push(`Soil: ${facts.environment.soilType}`);
    if (facts.demographics?.population) lines.push(`Tract Population: ${facts.demographics.population}`);
    if (facts.demographics?.medianIncome) lines.push(`Tract Median Income: $${facts.demographics.medianIncome.toLocaleString("en-US")}`);
    if (typeof facts.scores?.riskScore === "number") lines.push(`Hazard risk score: ${facts.scores.riskScore} of 100, higher is riskier`);
    if (typeof facts.hazards?.wetlandsPresent === "boolean") {
      lines.push(`Wetlands: ${facts.hazards.wetlandsPresent ? "mapped at the pin" : "none mapped at the pin (the rest of the parcel wasn't checked)"}`);
    }
    if (facts.elevation?.elevationFeet) lines.push(`Elevation: ${facts.elevation.elevationFeet} ft`);
    const highways = facts.transportation?.highwaysWithin5Miles;
    if (Array.isArray(highways)) lines.push(`Highways within 5 miles: ${highways.length > 0 ? highways.join(", ") : "none found"}. This doesn't show legal road access.`);
  }
  lines.push("--- END PROPERTY CONTEXT ---");
  return lines.join("\n");
}
